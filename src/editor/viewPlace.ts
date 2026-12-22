import { anchorsOf, type AlignedPane, type Anchor, type SplitAlignment } from "./splitAlign";
import type { ScrollSync } from "./scrollSync";
import type { EditorLayout } from "../state/types";

type Height = (block?: Anchor) => number;

interface Passage {
  start?: Anchor;
  end?: Anchor;
  fraction: number;
}

export function betweenBlocks(top: number, blocks: readonly Anchor[], height: Height): Passage {
  let low = 0;
  let high = blocks.length;
  let start: Anchor | undefined;
  let end: Anchor | undefined;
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

export function heightAt(place: Passage, height: Height): number {
  const start = place.start ? height(place.start) : 0;
  const end = height(place.end);
  return start + (end - start) * place.fraction;
}

type Side = "doc" | "source";

interface Pane {
  el: HTMLElement;
  blocks: AlignedPane;
}

interface Place {
  passage: Passage | null;
  splitSide: Side;
  above: number;
}

interface HeldPlace {
  place: Place;
  scrolls: Map<HTMLElement, { top: number; height: number }>;
  stop: () => void;
}

function heights(pane: Pane, side: Side, scroller: HTMLElement): Height {
  const origin = pane.el === scroller ? 0
    : pane.el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
  return (block) => {
    const measured = pane.blocks.measure(block ? [{ at: block[side], text: block.text }] : [], true);
    if (!measured) return NaN;
    if (!block) return origin + measured.end;
    // At the start of the document space goes above the padding, not the text.
    return origin + (side === "doc" && block.doc <= 0 ? measured.tops[0] : measured.starts[0]);
  };
}

function passageAt(top: number, height: Height, source: AlignedPane, doc: AlignedPane): Passage {
  const outline = doc.outline() ?? [];
  const starts = doc.sourceStarts?.();
  if (starts && starts.length === outline.length) {
    const anchors = outline.map((block, i) => ({
      doc: block.at, source: starts[i], text: !!block.text, spaceable: !!block.spaceable,
    }));
    const passage = betweenBlocks(top, anchors, height);
    // Only the split's outlines also pair individual list items and table rows.
    if (!passage.start || !outline[anchors.indexOf(passage.start)].children?.length) return passage;
  }
  return betweenBlocks(top, anchorsOf(source.outline(true) ?? [], outline), height);
}

export class ViewPlace {
  private held: HeldPlace | null = null;

  constructor(private readonly split: SplitAlignment, private readonly sync: ScrollSync) {}

  forget(): void {
    this.held?.stop();
    this.held = null;
  }

  private unmoved(measuring = false): boolean {
    return !!this.held && [...this.held.scrolls].every(([el, { top, height }]) =>
      el.scrollTop === top || (measuring && el.scrollHeight !== height));
  }

  change(area: HTMLElement, doc: Pane, source: Pane, from: EditorLayout, to: EditorLayout): () => void {
    const panes = { doc, source };
    const side = from === "markdown" || (from === "split" && to === "markdown") ? "source" : "doc";
    const before = from === "document" ? area : panes[side].el;
    // Keep the original passage across a round trip. A shorter view can only
    // scroll to its end, and even an unclamped scroll rounds to whole pixels.
    let place = this.unmoved() ? this.held?.place : null;
    this.forget();
    if (!place) {
      const { natural, above } = this.split.withoutSpace(side, before.scrollTop);
      const passage = before.scrollTop === 0 ? null : passageAt(natural, heights(panes[side], side, before), source.blocks, doc.blocks);
      place = { passage, above, splitSide: from === "split" ? side : "doc" };
    }

    return () => this.restore(area, panes, to, place);
  }

  private restore(area: HTMLElement, panes: Record<Side, Pane>, to: EditorLayout, place: Place): void {
    const { passage, above } = place;
    const target = to === "split" ? place.splitSide : to === "markdown" ? "source" : "doc";
    const pane = panes[target];
    const scroller = to === "document" ? area : pane.el;
    if (to !== "split" && passage?.start) pane.blocks.reveal?.(passage.start[target]);
    if (to === "split") this.split.align();

    // CodeMirror can replace estimates as lines wrap, and images can load
    // later. Follow those changes only until the reader takes over.
    const scrolls: HeldPlace["scrolls"] = new Map();
    const controller = new AbortController();
    let frame: number | null = null;
    const restore = (): void => {
      frame = null;
      if (!this.unmoved(true)) return this.forget();
      const top = passage ? this.split.withSpace(target, heightAt(passage, heights(pane, target, scroller)), above) : 0;
      if (!Number.isFinite(top)) return this.forget();
      for (const el of to === "split" ? [panes.doc.el, panes.source.el] : [scroller]) {
        this.sync.scrollQuietly(el, top);
        scrolls.set(el, { top: el.scrollTop, height: el.scrollHeight });
      }
    };
    const schedule = (): void => {
      if (!controller.signal.aborted) frame ??= requestAnimationFrame(restore);
    };
    const stopListening = pane.blocks.onLayoutChange(schedule);
    const stop = (): void => {
      controller.abort();
      stopListening();
      if (frame !== null) cancelAnimationFrame(frame);
    };
    const options = { capture: true, passive: true, signal: controller.signal };
    for (const event of ["pointerdown", "keydown", "wheel", "beforeinput"]) area.addEventListener(event, stop, options);
    area.addEventListener("scroll", () => {
      if (!this.unmoved(true)) this.forget();
    }, options);
    this.held = { place, scrolls, stop };
    restore();
    schedule();
  }
}
