import { anchorsOf, type AlignedPane, type OutlineBlock, type SplitAlignment } from "./splitAlign";
import type { ScrollSync } from "./scrollSync";
import type { EditorLayout } from "../state/types";

interface Block {
  doc: number;
  source?: number;
  text: boolean;
}

type Height<T = Block> = (block?: T) => number;

interface Passage<T = Block> {
  start?: T;
  end?: T;
  fraction: number;
}

export function betweenBlocks<T>(top: number, blocks: readonly T[], height: Height<T>): Passage<T> {
  let low = 0;
  let high = blocks.length;
  let start: T | undefined;
  let end: T | undefined;
  let above = 0;
  let below = height();
  while (low < high) {
    let mid = (low + high) >>> 1;
    let y = height(blocks[mid]);
    while (!Number.isFinite(y) && ++mid < high) y = height(blocks[mid]);
    if (mid === high) {
      high = (low + high) >>> 1;
    } else if (y <= top + 0.5) {
      above = y;
      start = blocks[mid];
      low = mid + 1;
    } else {
      below = y;
      end = blocks[mid];
      high = mid;
    }
  }
  return { start, end, fraction: below > above ? Math.max(0, (top - above) / (below - above)) : 0 };
}

export function heightAt<T>(place: Passage<T>, height: Height<T>): number {
  const start = place.start ? height(place.start) : 0;
  const end = height(place.end);
  return start + (end - start) * place.fraction;
}

type Side = "doc" | "source";

interface Pane {
  el: HTMLElement;
  blocks: AlignedPane;
}

type Panes = Partial<Record<Side, Pane>>;
type Scroll = { top: number; height: number; width: number };

function scrollOf(el: HTMLElement): Scroll {
  return { top: el.scrollTop, height: el.scrollHeight, width: el.clientWidth };
}

interface Reading {
  passage?: Passage;
  /** The passage by top-level blocks, whose Markdown positions are known
   *  without the other editor. */
  coarse?: Passage;
  line?: { at: number; fraction: number };
  splitSide: Side;
  above: number;
}

function readingSide(layout: EditorLayout, reading?: Reading): Side {
  if (layout === "split") return reading?.splitSide ?? "doc";
  return layout === "markdown" ? "source" : "doc";
}

export interface Place {
  layout: EditorLayout;
  scroll: Scroll;
  reading?: Reading;
  dropped?: boolean;
}

interface HeldPlace {
  reading: Reading;
  scrolls: Map<HTMLElement, Scroll>;
  stop?: () => void;
}

function heights(pane: Pane, side: Side, scroller: HTMLElement): Height {
  const origin = pane.el === scroller ? 0
    : pane.el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
  return (block) => {
    // At the start of the document space goes above the padding, not the block.
    const first = side === "doc" && !!block && block.doc <= 0;
    const at = block?.[side];
    if (block && at === undefined) return NaN;
    const measured = pane.blocks.measure(at === undefined ? [] : [{ at, text: !!block?.text && !first }], true);
    if (!measured) return NaN;
    return origin + (!block ? measured.end : first ? measured.tops[0] : measured.starts[0]);
  };
}

function documentBlocks(doc: AlignedPane, outline: readonly OutlineBlock[]): Block[] {
  const starts = doc.sourceStarts?.();
  return outline.map((block, i) => ({
    doc: block.at, source: starts?.length === outline.length ? starts[i] : undefined, text: !!block.text,
  }));
}

function withChildren(outline: readonly OutlineBlock[]): Block[] {
  return outline.flatMap((block) => [{ doc: block.at, text: !!block.text }, ...withChildren(block.children ?? [])]);
}

function passageAt(top: number, height: Height, doc: AlignedPane, source?: AlignedPane): Pick<Reading, "passage" | "coarse"> {
  const outline = doc.outline() ?? [];
  const blocks = documentBlocks(doc, outline);
  if (!source || blocks[0]?.source !== undefined) {
    const passage = betweenBlocks(top, blocks, height);
    if (!passage.start || !outline[blocks.indexOf(passage.start)].children?.length) return { passage };
    // Only the split's outlines also pair individual list items and table rows.
    if (!source) return { passage: betweenBlocks(top, withChildren(outline), height), coarse: passage };
  }
  return { passage: betweenBlocks(top, anchorsOf(source.outline(true) ?? [], outline), height) };
}

/** A tab can leave before its other editor has ever been built. */
function pair(reading: Reading, target: Side, { doc, source }: Panes): void {
  const { passage, line } = reading;
  if (doc && target === "doc" && !passage && line) {
    const outline = doc.blocks.outline() ?? [];
    const blocks = source ? anchorsOf(source.blocks.outline(true) ?? [], outline) : documentBlocks(doc.blocks, outline);
    if (blocks[0]?.source === undefined) return;
    const match = betweenBlocks(line.at, blocks, (block) => block?.source ?? Infinity);
    if (match.start?.source === line.at) match.fraction = line.fraction;
    reading.passage = match;
  }
  if (target === "source" && !line && passage) {
    const open = [passage.start, passage.end].filter((block): block is Block => !!block && block.source === undefined);
    if (open.length && doc && source) {
      const blocks = anchorsOf(source.blocks.outline(true) ?? [], doc.blocks.outline() ?? []);
      // A list item's first paragraph has no pair of its own, as it starts on
      // the item's line.
      for (const block of open) block.source = blocks.filter((pair) => pair.doc <= block.doc).at(-1)?.source;
    }
    if (open.some((block) => block.source === undefined)) reading.passage = reading.coarse ?? passage;
  }
}

export class ViewPlace {
  private held: HeldPlace | null = null;

  constructor(private readonly split: SplitAlignment, private readonly sync: ScrollSync) {}

  get holds(): boolean {
    return this.held !== null;
  }

  forget(): void {
    this.held?.stop?.();
    this.held = null;
  }

  private unmoved(measuring = false): boolean {
    return !!this.held && [...this.held.scrolls].every(([el, { top, height, width }]) =>
      el.scrollTop === top || (measuring && (el.scrollHeight !== height || el.clientWidth !== width)));
  }

  leave(area: HTMLElement, panes: Panes, layout: EditorLayout): Place | undefined {
    // Keep the original passage across a round trip. A shorter view can only
    // scroll to its end, and even an unclamped scroll rounds to whole pixels.
    let reading = this.unmoved() ? this.held?.reading : undefined;
    this.forget();
    const side = readingSide(layout, reading);
    const pane = panes[side];
    if (!pane) return;
    const before = layout === "document" ? area : pane.el;
    const scroll = scrollOf(before);
    if (!reading) {
      const { natural, above } = this.split.withoutSpace(side, scroll.top);
      const passages = scroll.top && panes.doc
        ? passageAt(natural, heights(pane, side, before), panes.doc.blocks, panes.source?.blocks) : {};
      // Find can scroll the split's document pane alone. Otherwise keep the
      // Markdown line too, including lines with no block in the document.
      const readLine = layout === "markdown" || (layout === "split" && !this.sync.isAhead(pane.el));
      const line = scroll.top && readLine ? panes.source?.blocks.lineAtTop?.() : undefined;
      reading = { ...passages, above, splitSide: side, line };
    }
    return { layout, scroll, reading };
  }

  arrive(area: HTMLElement, panes: Panes, to: EditorLayout, place: Place): void {
    const { reading, scroll } = place;
    const same = to === place.layout;
    if (same && scroll.top === 0 && !reading?.passage && !reading?.line) return;
    const target = readingSide(to, reading);
    const pane = panes[target];
    if (!pane) return;
    const scroller = to === "document" ? area : pane.el;
    const scrollers = to === "split" && panes.doc && panes.source ? [panes.doc.el, panes.source.el] : [scroller];
    if (to === "split") this.split.align();
    if (!reading) {
      if (same && to !== "document") for (const el of scrollers) this.sync.scrollQuietly(el, scroll.top);
      return;
    }
    if (same && !place.dropped && scroller.scrollTop === scroll.top &&
        scroller.scrollHeight === scroll.height && scroller.clientWidth === scroll.width) {
      this.held = { reading, scrolls: new Map(scrollers.map((el) => [el, scrollOf(el)])) };
      return;
    }

    pair(reading, target, panes);
    const { passage, above } = reading;
    if (target === "doc" && reading.line && !passage) return;
    const at = target === "source" ? reading.line?.at ?? passage?.start?.source : passage?.start?.doc;
    if (to !== "split" && at !== undefined) pane.blocks.reveal?.(at);
    if (to === "split") this.split.heldSide = target;

    // CodeMirror can replace estimates as lines wrap, and images can load
    // later. Follow those changes only until the reader takes over.
    const scrolls: HeldPlace["scrolls"] = new Map();
    const controller = new AbortController();
    let frame: number | null = null;
    const restore = (): void => {
      frame = null;
      const start = passage?.start?.source;
      let line = target === "source" ? reading.line : undefined;
      if (target === "source" && !line && start !== undefined) {
        // A block in a folded section shows as the section's heading.
        const row = pane.blocks.rowOf?.(start);
        if (row && row.at !== start) line = { at: row.at, fraction: 0 };
      }
      const natural = line
        ? (pane.blocks.measure([{ at: line.at, text: false }], true)?.tops[0] ?? NaN) + line.fraction * (pane.blocks.rowOf?.(line.at)?.height ?? 0)
        : passage ? heightAt(passage, heights(pane, target, scroller)) : 0;
      const top = passage || line ? this.split.withSpace(target, natural, above) : 0;
      if (!Number.isFinite(top)) return this.forget();
      for (const el of scrollers) {
        this.sync.scrollQuietly(el, top);
        scrolls.set(el, scrollOf(el));
      }
    };
    const schedule = (): void => {
      if (!controller.signal.aborted) frame ??= requestAnimationFrame(restore);
    };
    const stopListening = pane.blocks.onLayoutChange(schedule);
    const stop = (): void => {
      this.split.heldSide = null;
      controller.abort();
      stopListening();
      if (frame !== null) cancelAnimationFrame(frame);
    };
    const options = { capture: true, passive: true, signal: controller.signal };
    for (const event of ["pointerdown", "keydown", "wheel", "beforeinput"]) area.addEventListener(event, stop, options);
    area.addEventListener("scroll", () => {
      // CodeMirror scrolls by itself after it has measured lines, which has
      // already scheduled a restore.
      if (frame === null && !this.unmoved(true)) this.forget();
    }, options);
    this.held = { reading, scrolls, stop };
    restore();
    schedule();
  }
}
