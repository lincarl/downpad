import type { Node } from "@milkdown/kit/prose/model";
import { Plugin, PluginKey } from "@milkdown/kit/prose/state";
import { Mapping, StepMap, type Transform } from "@milkdown/kit/prose/transform";
import { closeHistory } from "@milkdown/kit/prose/history";
import { Decoration, DecorationSet } from "@milkdown/kit/prose/view";
import { $prose } from "@milkdown/kit/utils";
import { managedSpellingAvailable, proseWords, SpellingController, spellingEdits, type SpellingWord } from "../spelling";
import { FrontmatterSpelling } from "./frontmatterSpelling";
import { frontmatterOf } from "./frontmatterHistory";

/** The text of a textblock with a space for each position of inline code and
 *  other nodes, so offsets into it are positions in the block. */
function proseText(block: Node): string {
  let text = "";
  block.forEach((child, offset) => {
    text += " ".repeat(offset - text.length);
    text += child.isText && !child.marks.some((mark) => mark.type.spec.code || mark.type.name === "inlineCode")
      ? child.text : " ".repeat(child.nodeSize);
  });
  return text;
}

/** Collect complete prose textblocks, joining text across formatting marks. */
export function documentSpellingWords(doc: Node): SpellingWord[] {
  const words: SpellingWord[] = [];
  doc.descendants((node, position) => {
    if (node.type.spec.code) return false;
    if (!node.isTextblock) return true;
    for (const word of proseWords(proseText(node), position + 1)) words.push(word);
    return false;
  });
  return words;
}

/** Where a change at `position` starts (`direction` -1) or ends (1) once it
 *  covers all unspaced text around it. U+FEFF does not end a word, though `\s`
 *  matches it. */
function runEdge(doc: Node, position: number, direction: -1 | 1): number {
  const $position = doc.resolve(position);
  if (!$position.parent.isTextblock) return position;
  const text = proseText($position.parent);
  let offset = $position.parentOffset;
  while (/[\S\uFEFF]/.test(text.charAt(direction < 0 ? offset - 1 : offset))) offset += direction;
  const edge = $position.start() + offset;
  // A mapping keeps a mark that spans exactly the changed range, so start one
  // position early. Ending one late would touch the next block, and
  // ProseMirror then rebuilds every mark in it, such as a whole table's.
  return direction < 0 ? edge - 1 : edge;
}

/** The change from `before` to `after`, widened to all unspaced text around it.
 *  Comparing the documents also finds changes of formatting and block type,
 *  which a step's own map leaves out. */
function changedRun(before: Node, after: Node): StepMap | null {
  const start = before.content.findDiffStart(after.content);
  const end = before.content.findDiffEnd(after.content);
  if (start === null || !end) return null;
  // Both searches can match text that repeats around the change. Any place
  // within the repeat describes the same change.
  const from = runEdge(before, Math.min(start, end.a, end.b), -1);
  const to = runEdge(before, end.a, 1);
  return new StepMap([from, to - from, to - from + end.b - end.a]);
}

/** Carry marks through `transform`, without those in text that changed. All
 *  unspaced text around a change loses its marks, since "don" turns into
 *  "don't" and a word into part of a URL without a change to the marked text.
 *  Each step counts on its own, so marks between two changes stay. */
export function keepSpellingMarks(marks: DecorationSet, transform: Transform): DecorationSet {
  if (marks === DecorationSet.empty) return marks;
  const { docs, doc } = transform;
  const changes = docs.flatMap((before, step) => changedRun(before, docs[step + 1] ?? doc) ?? []);
  return marks.map(new Mapping(changes), doc);
}

/** Turn the current marks into marks for exactly `words`, keeping those that
 *  already match, so the view redraws only the differences. */
export function paintSpellingMarks(marks: DecorationSet, doc: Node, words: SpellingWord[]): DecorationSet {
  if (!words.length) return DecorationSet.empty;
  const stale = new Map(marks.find().map((mark) => [mark.from, mark]));
  const missing = words.filter(({ from, to }) => {
    if (stale.get(from)?.to !== to) return true;
    stale.delete(from);
    return false;
  });
  return marks
    .remove([...stale.values()])
    .add(doc, missing.map(({ from, to }) => Decoration.inline(from, to, { class: "md-spelling-error" })));
}

/** Keep spelling decorations out of document content, selection and undo. */
export function documentSpelling(frontmatter?: () => { root: HTMLElement | null; panel: HTMLElement | null }) {
  let controller: SpellingController | null = null;
  let metadata: FrontmatterSpelling | null = null;
  const key = new PluginKey<DecorationSet>("document-spelling");
  return {
    controller: () => controller,
    metadata: () => metadata,
    plugin: $prose(() => new Plugin<DecorationSet>({
      key,
      state: {
        init: () => DecorationSet.empty,
        apply(transaction, previous) {
          const words: SpellingWord[] | undefined = transaction.getMeta(key);
          if (words) return paintSpellingMarks(previous, transaction.doc, words);
          return keepSpellingMarks(previous, transaction);
        },
      },
      props: {
        decorations: (state) => key.getState(state),
        attributes: managedSpellingAvailable() ? { spellcheck: "false" } : {},
      },
      view(view) {
        if (!managedSpellingAvailable()) return {};
        const root = frontmatter?.().root;
        if (root) metadata = new FrontmatterSpelling(root, () => frontmatter?.().panel ?? null, view);
        controller = new SpellingController({
          root: view.dom,
          snapshot: () => {
            const { doc } = view.state;
            return { token: doc, words: async () => documentSpellingWords(doc) };
          },
          paint: (words) => view.dispatch(view.state.tr.setMeta(key, words).setMeta("addToHistory", false)),
          positionAt: (x, y) => view.posAtCoords({ left: x, top: y })?.pos ?? null,
          replace: (word, replacement) => {
            const transaction = closeHistory(view.state.tr);
            for (const edit of spellingEdits(word, replacement).reverse()) transaction.insertText(edit.insert, edit.from, edit.to);
            view.dispatch(transaction);
            view.dispatch(closeHistory(view.state.tr).setMeta("addToHistory", false));
            view.focus();
          },
        });
        return {
          update(current, previous) {
            if (current.state.doc !== previous.doc) controller?.changed();
            if (frontmatterOf(current.state).block !== frontmatterOf(previous).block) metadata?.changed();
          },
          destroy() {
            controller?.destroy();
            controller = null;
            metadata?.destroy();
            metadata = null;
          },
        };
      },
    })),
  };
}
