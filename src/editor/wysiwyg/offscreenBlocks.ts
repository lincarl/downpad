// Lets the browser skip the layout and painting of large tables, lists and
// quotes that are off screen in the Document view, so a document with many of
// them opens without laying all of it out. Other blocks are laid out as ever.
// They cost little, and watching thousands of them slowed down typing.
//
// A skipped block has `content-visibility: auto`, with an estimated height
// (blockHeights.ts) or the height it had when it was last near the screen. The
// browser can remember that height itself (`contain-intrinsic-height: auto`),
// but keeps it after the page's width or the text size has changed.
//
// `content-visibility: auto` also contains a block that is on screen. It would
// clip a table's handles and keep a table wider than the page from scrolling
// the page sideways. So a block near the screen does not have it.
//
// The styles go on as an animation that holds its only frame. Attributes would
// make ProseMirror draw the block again, and as node decorations they broke
// input method compositions over a selected block and Crepe's table handles.
// app.css overrides them in the Split view, whose row alignment measures every
// block.

import type { Node as ProseNode } from "@milkdown/kit/prose/model";
import { Plugin } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";
import { $prose } from "@milkdown/kit/utils";
import { estimatedHeight, type PageMetrics } from "./blockHeights";

/** The page at the default settings in a wide window, until it is measured. */
const DEFAULT_PAGE: PageMetrics = { column: 900, scale: 1, character: 8 };
const SAMPLE = "The quick brown fox jumps over the lazy dog, and then it rests for a while.";
/** How many screens around the screen blocks count as near it. Chromium lays out
 *  blocks with `content-visibility: auto` within 1.5. A page more lets
 *  `keepingPlace` lay them out first, also when a key turns a page. */
const NEAR = 2.5;
/** How many paragraphs or cells make a block worth skipping. */
const LARGE = 8;

function isLarge(node: ProseNode): boolean {
  let texts = 0;
  node.descendants((child) => {
    if (child.isTextblock) texts += 1;
    return texts < LARGE && !child.isTextblock;
  });
  return texts >= LARGE;
}

/** The average width of a character of body text in `font`. */
function characterWidth(page: Document, font: string): number {
  const context = page.createElement("canvas").getContext("2d");
  if (!context) return DEFAULT_PAGE.character;
  context.font = font;
  return context.measureText(SAMPLE).width / SAMPLE.length;
}

class OffscreenBlocks {
  private readonly area: HTMLElement | null;
  private readonly skipped = new Map<Element, Animation>();
  /** The height each large block takes while it is skipped. */
  private readonly heights = new Map<Element, number>();
  private page = DEFAULT_PAGE;
  private font = "";
  private readonly screen = new IntersectionObserver((entries) => this.follow(entries), { scrollMargin: `${NEAR * 100}% 0px` });
  private readonly changes = new MutationObserver((records) => this.update(records));
  private readonly size = new ResizeObserver(([entry]) => this.resize(entry?.contentRect.width ?? 0));

  constructor(private readonly view: EditorView) {
    this.area = view.dom.closest<HTMLElement>(".editor-area");
    this.watchNew();
    for (const block of this.heights.keys()) this.skip(block);
    this.changes.observe(view.dom, { childList: true });
    this.size.observe(view.dom);
  }

  /** Lay out the block and those that will be near the screen with it, before
   *  a scroll to it. Laid out after the scroll, they could push it off screen,
   *  and a skipped block does not let the page scroll sideways. */
  show(block: Element): void {
    // A hidden document has no layout, so every block would count as near.
    if (this.view.dom.clientHeight === 0) return;
    const reach = (this.area?.clientHeight ?? 0) * NEAR;
    const { top, bottom } = block.getBoundingClientRect();
    const around = [block];
    for (const side of ["previousElementSibling", "nextElementSibling"] as const) {
      for (let next = block[side]; next; next = next[side]) {
        const box = next.getBoundingClientRect();
        if (box.bottom < top - reach || box.top > bottom + reach) break;
        around.push(next);
      }
    }
    for (const near of around.filter((candidate) => this.skipped.has(candidate))) {
      this.reveal(near);
      // Observing it anew reports it once more, so it is skipped again should
      // the scroll end elsewhere.
      this.screen.unobserve(near);
      this.screen.observe(near);
    }
  }

  destroy(): void {
    this.changes.disconnect();
    this.size.disconnect();
    this.screen.disconnect();
  }

  private inSplit(): boolean {
    return this.area?.classList.contains("split") ?? false;
  }

  get doc(): ProseNode {
    return this.view.state.doc;
  }

  /** Each top-level block's element and node. */
  *blocks(): Generator<[Element, ProseNode]> {
    const { doc } = this;
    let index = 0;
    for (const element of this.view.dom.children) {
      if (element.matches(".ProseMirror-widget, .prosemirror-virtual-cursor")) continue;
      const node = doc.maybeChild(index++);
      if (node) yield [element, node];
    }
  }

  private watchNew(): void {
    for (const [element, node] of this.blocks()) {
      if (this.heights.has(element) || !isLarge(node)) continue;
      this.heights.set(element, estimatedHeight(node, this.page));
      this.screen.observe(element);
    }
  }

  private skip(block: Element): void {
    this.skipped.get(block)?.cancel();
    const height = `${this.heights.get(block) ?? 0}px`;
    this.skipped.set(
      block,
      block.animate({ contentVisibility: ["auto", "auto"], containIntrinsicHeight: [height, height] }, { duration: 0, fill: "forwards" }),
    );
  }

  private reveal(block: Element): void {
    this.skipped.get(block)?.cancel();
    this.skipped.delete(block);
  }

  /** Run `change`, which can change the heights of blocks above the screen,
   *  without moving what is on it. Chromium's scroll anchoring leaves out some
   *  of these changes, such as while the caret that Crepe draws is on screen. */
  private keepingPlace(change: () => void): void {
    const { area } = this;
    if (!area || this.inSplit() || area.scrollTop === 0) return change();
    const { top, bottom } = area.getBoundingClientRect();
    let held: Element | null = null;
    for (const [block] of this.blocks()) {
      const box = block.getBoundingClientRect();
      if (box.bottom <= top) continue;
      if (box.top >= bottom) break;
      held ??= block;
      if (box.top < top || box.bottom > bottom) continue;
      held = block;
      break;
    }
    const before = held?.getBoundingClientRect().top ?? 0;
    change();
    area.scrollTop += (held?.getBoundingClientRect().top ?? 0) - before;
  }

  private follow(entries: IntersectionObserverEntry[]): void {
    const nearing = entries.filter(({ target, isIntersecting }) => isIntersecting && this.skipped.has(target));
    if (nearing.length > 0) this.keepingPlace(() => nearing.forEach(({ target }) => this.reveal(target)));
    for (const { target, isIntersecting, boundingClientRect } of entries) {
      // In a hidden pane no block is on screen or has a height. They stay as
      // they are until the pane shows again.
      if (boundingClientRect.height === 0) continue;
      if (!isIntersecting && !this.skipped.has(target) && target.scrollWidth <= target.clientWidth) {
        // A block wider than the page stays, as it lets the page scroll sideways.
        if (!this.inSplit()) this.heights.set(target, boundingClientRect.height);
        this.skip(target);
      }
    }
  }

  private update(records: MutationRecord[]): void {
    let added = false;
    for (const { addedNodes, removedNodes } of records) {
      for (const node of removedNodes) {
        if (!(node instanceof Element) || node.parentNode === this.view.dom) continue;
        this.screen.unobserve(node);
        this.reveal(node);
        this.heights.delete(node);
      }
      added ||= [...addedNodes].some((node) => node instanceof Element && node.matches(".milkdown-table-block, ul, ol, blockquote"));
    }
    if (added) this.watchNew();
  }

  private resize(column: number): void {
    if (column <= 0 || this.inSplit()) return;
    const { view } = this;
    const { fontFamily, fontSize } = getComputedStyle(view.dom);
    const font = `${fontSize} ${fontFamily}`;
    if (this.page.column === column && this.font === font) return;
    const character = this.font === font ? this.page.character : characterWidth(view.dom.ownerDocument, font);
    this.font = font;
    this.page = { column, scale: parseFloat(fontSize) / 16, character };
    if (this.heights.size === 0) return;
    this.keepingPlace(() => {
      for (const [element, node] of this.blocks()) {
        if (!this.heights.has(element)) continue;
        this.heights.set(element, estimatedHeight(node, this.page));
        if (this.skipped.has(element)) this.skip(element);
      }
    });
  }
}

const active = new WeakMap<Element, OffscreenBlocks>();

/** The blocks of the document view whose editable element is `editor`. */
export function blocksOf(editor: Element): Pick<OffscreenBlocks, "doc" | "blocks" | "show"> | undefined {
  return active.get(editor);
}

/** Lay out the top-level block at `pos` and those around it, before code
 *  measures it to scroll to it. */
export function showBlockAt(view: EditorView, pos: number): void {
  const $pos = view.state.doc.resolve(pos);
  const dom = view.nodeDOM($pos.depth > 0 ? $pos.before(1) : pos);
  if (dom instanceof Element) active.get(view.dom)?.show(dom);
}

export const offscreenBlocks = $prose(
  () =>
    new Plugin({
      view: (view) => {
        const blocks = new OffscreenBlocks(view);
        active.set(view.dom, blocks);
        return { destroy: () => blocks.destroy() };
      },
      props: {
        handleScrollToSelection: (view) => {
          showBlockAt(view, view.state.selection.head);
          return false;
        },
        // Chromium itself moves the caret to the end of the document.
        handleKeyDown: (view, { key, ctrlKey, metaKey }) => {
          const toEnd = (key === "End" && ctrlKey) || (key === "ArrowDown" && metaKey);
          if (toEnd && view.dom.lastElementChild) active.get(view.dom)?.show(view.dom.lastElementChild);
          return false;
        },
      },
    }),
);
