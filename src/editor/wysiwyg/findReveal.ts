// Shows the find card's matches where ProseMirror cannot (spec §5.13).
//   - Crepe draws each code block with its own CodeMirror editor, which ignores
//     ProseMirror's decorations. The matches inside a block are handed to its
//     editor as CodeMirror marks with the same classes instead. Crepe creates a
//     block's editor only when the block nears the screen, which can be after
//     the search ran, so a new editor asks for its marks.
//   - ProseMirror's scrollIntoView does nothing while focus is in the find card,
//     so the current match is scrolled to directly. The card floats over the
//     top right of the page, and the match is scrolled clear of it
//     (`revealSpan`), also in the Markdown view and the frontmatter table.

import { EditorSelection, StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView as CodeMirror, ViewPlugin, type DecorationSet } from "@codemirror/view";
import type { EditorState, PluginView } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";
import type { MatchRange } from "./findEngine";
import { showBlockAt } from "./offscreenBlocks";

/** The find plugin's matches as document positions, with the 0-based index of the current one. */
interface Matches {
  ranges: readonly MatchRange[];
  current: number;
}

/** Fired on a code block's editor once Crepe has put it into the document. */
const CODE_BLOCK_READY = "downpad-code-block-ready";

const matchMark = Decoration.mark({ class: "md-find-match" });
const currentMark = Decoration.mark({ class: "md-find-match md-find-current" });
const setMarks = StateEffect.define<DecorationSet>();

const marksField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(marks, tr) {
    for (const effect of tr.effects) if (effect.is(setMarks)) return effect.value;
    return marks.map(tr.changes);
  },
  provide: (field) => CodeMirror.decorations.from(field),
});

/** CodeMirror extension for Crepe's code blocks that draws the find card's matches. */
export const codeBlockFindHighlights: Extension = [
  marksField,
  ViewPlugin.define((cm) => {
    // Crepe adds the editor to the block right after creating it.
    queueMicrotask(() => cm.dom.dispatchEvent(new Event(CODE_BLOCK_READY, { bubbles: true })));
    return {};
  }),
];

/**
 * The code block each document view last scrolled to before Crepe drew the
 * block's editor. The editor's lines are taller than the placeholder's, so the
 * current match is scrolled to again once that editor is ready.
 */
const awaitingEditor = new WeakMap<EditorView, Element>();

/** What each document view calls right before find scrolls it (see `codeBlockMatchesView`). */
const beforeScroll = new WeakMap<EditorView, () => void>();

/**
 * ProseMirror plugin view that marks the matches `read` returns in the code
 * blocks, whenever the matches change and whenever a block's editor is created.
 * `onScroll` runs right before find scrolls the page to a match, including the
 * second scroll once a code block's editor is drawn, which can come well after
 * the find step that asked for it.
 */
export function codeBlockMatchesView(
  view: EditorView,
  read: (state: EditorState) => Matches | undefined,
  onScroll: () => void = () => {},
): PluginView {
  beforeScroll.set(view, onScroll);
  const paint = () => showCodeBlockMatches(view, read(view.state));
  const onReady = (event: Event) => {
    paint();
    if (!(event.target instanceof Node) || !awaitingEditor.get(view)?.contains(event.target)) return;
    awaitingEditor.delete(view);
    const matches = read(view.state);
    const current = matches?.ranges[matches.current];
    if (current) revealMatch(view, current);
  };
  view.dom.addEventListener(CODE_BLOCK_READY, onReady);
  return {
    update(_view, prevState) {
      if (read(view.state) !== read(prevState)) paint();
    },
    destroy() {
      view.dom.removeEventListener(CODE_BLOCK_READY, onReady);
      beforeScroll.delete(view);
    },
  };
}

/** The CodeMirror editor inside a code block's DOM, if Crepe has drawn it. */
export function codeMirrorIn(block: Node | null): CodeMirror | null {
  const dom = block instanceof HTMLElement ? block.querySelector(".cm-editor") : null;
  return dom instanceof HTMLElement ? CodeMirror.findFromDOM(dom) : null;
}

/** Mark each drawn code block's share of `matches`, or clear its marks. */
function showCodeBlockMatches(view: EditorView, matches: Matches | undefined): void {
  view.state.doc.descendants((node, pos) => {
    if (!node.type.spec.code) return !node.isTextblock;
    const cm = codeMirrorIn(view.nodeDOM(pos));
    const marked = cm?.state.field(marksField, false);
    if (!cm || !marked) return false;
    const start = pos + 1;
    const end = start + node.content.size;
    const marks = (matches?.ranges ?? []).flatMap((range, index) =>
      range.from >= start && range.to <= end
        ? [(index === matches?.current ? currentMark : matchMark).range(range.from - start, range.to - start)]
        : [],
    );
    // Leave blocks that have no marks and get none alone.
    if (marks.length || marked.size) cm.dispatch({ effects: setMarks.of(Decoration.set(marks)) });
    return false;
  });
}

/**
 * Scroll the find card's current match into view, clear of the card. A match
 * that is already visible and clear of the card stays put.
 */
export function revealMatch(view: EditorView, range: MatchRange): void {
  awaitingEditor.delete(view);
  beforeScroll.get(view)?.();
  showBlockAt(view, range.from);
  if (revealCodeBlockMatch(view, range)) return;
  revealSpan(view.dom, matchSpan(view, range));
}

function matchSpan(view: EditorView, range: MatchRange): Span {
  const start = view.coordsAtPos(range.from, 1);
  const end = view.coordsAtPos(range.to, -1);
  return spanBetween(start, end, () => textBox(view.domAtPos(range.from), view.domAtPos(range.to)));
}

/** A box in viewport pixels, such as a match's. */
export interface Span {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/**
 * The box of a match from caret `start` to caret `end`. A match that wraps
 * onto later lines runs from `start` to the end of its first line and from the
 * start of its last line to `end`, so the carets understate how wide it is.
 * Its width then comes from `text`, the box of its rendered text.
 */
function spanBetween(start: Span, end: Span, text: () => DOMRect): Span {
  const span = {
    left: Math.min(start.left, end.left),
    right: Math.max(start.right, end.right),
    top: start.top,
    bottom: end.bottom,
  };
  // The end caret is on a later line when its middle is below the start caret.
  if ((end.top + end.bottom) / 2 <= start.bottom) return span;
  const box = text();
  return { ...span, left: Math.min(span.left, box.left), right: Math.max(span.right, box.right) };
}

/** The box of the rendered text between two DOM positions, such as the
 *  editors' `domAtPos` give. */
function textBox(from: { node: Node; offset: number }, to: { node: Node; offset: number }): DOMRect {
  const range = document.createRange();
  range.setStart(from.node, from.offset);
  range.setEnd(to.node, to.offset);
  return range.getBoundingClientRect();
}

/** The box of the text from `from` to `to` in a CodeMirror editor, or null
 *  while CodeMirror has not drawn it. */
export function codeMirrorSpan(cm: CodeMirror, from: number, to: number): Span | null {
  const start = cm.coordsAtPos(from, 1);
  const end = cm.coordsAtPos(to, -1);
  return start && end ? spanBetween(start, end, () => textBox(cm.domAtPos(from), cm.domAtPos(to))) : null;
}

/** How far below the find card the room above a page's first line lets that line sit. */
const CARD_GAP = 12;

/** Pages that `revealSpan` gave room above their first line. */
const pagesWithRoom = new Set<HTMLElement>();

/**
 * Scroll the page around `inside` so `span` is visible and clear of the find
 * card, which floats over the top right of the page. A span out of view or
 * under the card is centred in the part of the page below the card, and a page
 * that scrolls sideways centres it that way too. A span that is visible and
 * clear of the card stays put.
 *
 * Near the start of the document the page can stop before the span is clear of
 * the card. The page then gets room above its first line, as tall as the card
 * reaches down into the page plus a gap, until `releaseFindRoom`.
 *
 * With `sideways` false, nothing scrolls sideways, for a span that another
 * scroll is about to move across.
 */
export function revealSpan(inside: Element, span: Span, { sideways = true } = {}): void {
  // Sideways first, as that can move the span under the card.
  const dx = sideways ? centerSideways(inside, span.left, span.right) : 0;
  const room = roomFor(inside, span, dx);
  if (!room) return;
  const { page, top, start, bottom } = room;
  if (span.top >= start && span.bottom <= bottom) return;
  const from = page.scrollTop;
  const target = from + (span.top + span.bottom) / 2 - (start + bottom) / 2;
  page.scrollTop = target;
  const scrolled = page.scrollTop - from;
  if (start === top || span.top - scrolled >= start - 0.5) return;
  // Top padding moves the match as well as extending the scroll range. Measure
  // that movement, including any browser scroll anchoring, before scrolling again.
  const before = inside.getBoundingClientRect().top;
  makeRoom(page, start - top + CARD_GAP);
  const shift = inside.getBoundingClientRect().top - before;
  page.scrollTop += target - from - scrolled + shift;
}

/** The page around `inside`, and from where to where it can show `span`, once
 *  that has moved left by `dx`, clear of the find card. */
function roomFor(inside: Element, span: Span, dx = 0): { page: HTMLElement; top: number; start: number; bottom: number } | null {
  const page = pageOf(inside);
  if (!page) return null;
  const top = page.getBoundingClientRect().top + page.clientTop;
  const bottom = top + page.clientHeight;
  // A span that shares columns with the card shows below it, unless a very
  // short page leaves no room for it there.
  const card = cardOver(span.left - dx, span.right - dx);
  const start = card && bottom - card.bottom >= span.bottom - span.top ? Math.max(top, card.bottom) : top;
  return { page, top, start, bottom };
}

/** Whether a match starts above the page's top edge, shows in full, or is
 *  hidden further down, off to the side or under the find card. */
export type Shown = "above" | "shown" | "hidden";

export function whereShown(inside: Element, span: Span): Shown {
  const room = roomFor(inside, span);
  if (!room) return "hidden";
  if (span.top < room.top - 1) return "above";
  if (span.top < room.start - 1 || span.bottom > room.bottom + 1) return "hidden";
  for (const { low, high } of sidewaysScrollers(inside)) {
    if (span.left < low - 1 || span.right > high + 1) return "hidden";
  }
  return "shown";
}

/** `whereShown` for the text from `from` to `to` in a CodeMirror editor. */
export function whereCodeMirrorShows(cm: CodeMirror, from: number, to: number): Shown {
  // The page may have just scrolled here. With a measurement pending,
  // coordsAtPos first draws the lines that show now.
  cm.requestMeasure();
  const span = codeMirrorSpan(cm, from, to);
  if (!span) return from < cm.viewport.from ? "above" : "hidden";
  return whereShown(cm.contentDOM, span);
}

/** `whereShown` for a match in the document. */
export function whereMatchShows(view: EditorView, range: MatchRange): Shown {
  const $from = view.state.doc.resolve(range.from);
  if (!$from.parent.type.spec.code) return whereShown(view.dom, matchSpan(view, range));
  const block = view.nodeDOM($from.before());
  const from = range.from - $from.start();
  const to = range.to - $from.start();
  const cm = codeMirrorIn(block);
  if (cm) return whereCodeMirrorShows(cm, from, to);
  // The placeholder wraps long lines, which the editor drawn in its place does
  // not, so a match that shows there can end up off to the side.
  const box = block instanceof HTMLElement ? placeholderBox(block, from, to) : null;
  return box && whereShown(view.dom, box) === "above" ? "above" : "hidden";
}

/** The position of what is at the page's top edge, as far down as blocks lie
 *  below each other. That is a paragraph or a list item, a table's row, whose
 *  cells lie side by side, or a line of a drawn code block. */
export function blockAtTop(view: EditorView): number {
  const top = pageTop(view.dom);
  let parent = view.state.doc;
  let start = 0;
  for (;;) {
    const starts: number[] = [];
    parent.forEach((_node, offset) => starts.push(start + offset));
    let low = 0;
    let high = starts.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const block = view.nodeDOM(starts[mid]);
      if (block instanceof HTMLElement && block.getBoundingClientRect().bottom <= top) low = mid + 1;
      else high = mid;
    }
    if (low === starts.length) return start + parent.content.size;
    const at = starts[low];
    const node = parent.child(low);
    const cm = node.type.spec.code ? codeMirrorIn(view.nodeDOM(at)) : null;
    if (cm) return at + 1 + lineAtTop(cm);
    if (node.isTextblock || node.childCount === 0 || node.type.spec.tableRole === "row") return at;
    parent = node;
    start = at + 1;
  }
}

/** The start of the line at the page's top edge. */
export function lineAtTop(cm: CodeMirror): number {
  cm.requestMeasure();
  return cm.lineBlockAtHeight(pageTop(cm.contentDOM) - cm.documentTop).from;
}

function pageTop(inside: Element): number {
  const page = pageOf(inside);
  return page ? page.getBoundingClientRect().top + page.clientTop + 1 : 0;
}

/** The index in `matches` of the first from `from` on that is not above the
 *  page's top edge, or their number when there is none. */
export function nextMatch<T extends MatchRange>(matches: readonly T[], from: number, where: (match: T) => Shown): number {
  let next = matches.findIndex((match) => match.to > from);
  while (next >= 0 && next < matches.length && where(matches[next]) === "above") next += 1;
  return next < 0 ? matches.length : next;
}

/** Give `page` at least `room` pixels above its first line. The pages' CSS
 *  reads it from --find-room. */
function makeRoom(page: HTMLElement, room: number): void {
  if (room > (parseFloat(page.style.getPropertyValue("--find-room")) || 0)) {
    page.style.setProperty("--find-room", `${Math.ceil(room)}px`);
  }
  pagesWithRoom.add(page);
}

/** Remove find's extra top space while keeping the visible content in place,
 *  unless the page has reached its start. */
export function releaseFindRoom(): void {
  for (const page of pagesWithRoom) {
    const height = page.scrollHeight;
    const from = page.scrollTop;
    page.style.removeProperty("--find-room");
    if (from > 0) page.scrollTop = Math.max(0, from - (height - page.scrollHeight));
  }
  pagesWithRoom.clear();
}

/** The page `inside` is on: its outermost ancestor that scrolls vertically,
 *  even while its content fits. That is the editor area, or a pane of the
 *  split or of the Markdown view. */
function pageOf(inside: Element): HTMLElement | null {
  let page: HTMLElement | null = null;
  for (let el = inside.parentElement; el; el = el.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(el).overflowY)) page = el;
  }
  return page;
}

/** The open find card's box, when it shares columns with `left` to `right`. */
function cardOver(left: number, right: number): DOMRect | null {
  const box = document.querySelector(".find-bar")?.getBoundingClientRect();
  return box?.height && box.left < right && box.right > left ? box : null;
}

/**
 * Scroll the nearest ancestor of `inside` that scrolls sideways so the span
 * from `left` to `right` (viewport pixels) is visible, centred when it was
 * not, as a table wider than the page scrolls the page sideways. Returns how
 * far the span moved left.
 */
function centerSideways(inside: Element, left: number, right: number): number {
  const [scroller] = sidewaysScrollers(inside);
  if (!scroller) return 0;
  const { el, low, high } = scroller;
  if (left >= low && right <= high) return 0;
  const from = el.scrollLeft;
  el.scrollLeft = from + (left + right) / 2 - (low + high) / 2;
  return el.scrollLeft - from;
}

/** The ancestors of `inside` that scroll sideways, nearest first, and from
 *  where to where each shows its content, without borders or scroll bars. */
function* sidewaysScrollers(inside: Element): Generator<{ el: HTMLElement; low: number; high: number }> {
  for (let el = inside.parentElement; el; el = el.parentElement) {
    if (el.scrollWidth <= el.clientWidth || !/auto|scroll/.test(getComputedStyle(el).overflowX)) continue;
    const low = el.getBoundingClientRect().left + el.clientLeft;
    yield { el, low, high: low + el.clientWidth };
  }
}

/** Scroll to a match inside a code block. False when `range` is not in one. */
function revealCodeBlockMatch(view: EditorView, range: MatchRange): boolean {
  const $from = view.state.doc.resolve(range.from);
  if (!$from.parent.type.spec.code) return false;
  const block = view.nodeDOM($from.before());
  if (!(block instanceof HTMLElement)) return false;
  const from = range.from - $from.start();
  const to = range.to - $from.start();
  const cm = codeMirrorIn(block);
  if (cm) {
    // A long block draws only the lines near the screen, so a line may have no
    // coordinates yet. CodeMirror scrolls a long line sideways, also the page
    // when it is scrolled sideways, and reaches lines it has not drawn, so this
    // scroll is only up or down. Before CodeMirror scrolls, a match far along a
    // long line lies past the block's edge, and centring on it would scroll the
    // whole page sideways when a wide table lets it.
    const span = codeMirrorSpan(cm, from, to);
    if (span) revealSpan(block, span, { sideways: false });
    const y = span ? "nearest" : "center";
    cm.dispatch({ effects: CodeMirror.scrollIntoView(EditorSelection.range(from, to), { y }) });
    // It does so in its next frame, which can move the match under the find
    // card. CodeMirror asked for that frame first, so this runs after it.
    requestAnimationFrame(() => {
      const after = codeMirrorSpan(cm, from, to);
      if (after) revealSpan(block, after);
    });
    return true;
  }
  awaitingEditor.set(view, block);
  // Crepe draws the editor only once the block is on screen, so the page may
  // also have to scroll sideways to it.
  const box = placeholderBox(block, from, to);
  if (!box) return false;
  revealSpan(block, box);
  return true;
}

/** The box of a code block's text from `from` to `to` while its editor is not
 *  drawn. The block then shows the same text in a placeholder, which wraps
 *  long lines. */
function placeholderBox(block: HTMLElement, from: number, to: number): DOMRect | null {
  const text = block.querySelector(".milkdown-code-block-placeholder code")?.firstChild;
  if (!(text instanceof Text)) return null;
  const range = document.createRange();
  range.setStart(text, from);
  range.setEnd(text, to);
  return range.getBoundingClientRect();
}
