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

export interface SourceLine {
  at: number;
  fraction: number;
}

interface Pane {
  el: HTMLElement;
  blocks: AlignedPane;
}

interface Place {
  passage: Passage | null;
  line?: SourceLine;
  splitSide: Side;
  above: number;
}

interface HeldPlace {
  place: Place;
  scrolls: Map<HTMLElement, { top: number; height: number; width: number }>;
  stop: () => void;
}

function heights(pane: Pane, side: Side, scroller: HTMLElement): Height {
  const origin = pane.el === scroller ? 0
    : pane.el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
  return (block) => {
    // At the start of the document space goes above the padding, not the block.
    const first = side === "doc" && !!block && block.doc <= 0;
    const measured = pane.blocks.measure(block ? [{ at: block[side], text: block.text && !first }] : [], true);
    if (!measured) return NaN;
    return origin + (!block ? measured.end : first ? measured.tops[0] : measured.starts[0]);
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

  get holds(): boolean {
    return this.held !== null;
  }

  forget(): void {
    this.held?.stop();
    this.held = null;
  }

  private unmoved(measuring = false): boolean {
    return !!this.held && [...this.held.scrolls].every(([el, { top, height, width }]) =>
      el.scrollTop === top || (measuring && (el.scrollHeight !== height || el.clientWidth !== width)));
  }

  change(area: HTMLElement, doc: Pane, source: Pane, from: EditorLayout, to: EditorLayout, splitLine?: SourceLine): () => void {
    const panes = { doc, source };
    // Find scrolls only the split's document pane. After a tab switch the
    // split is disconnected and has a saved source line unless Find moved it.
    const readSource = from === "split" && to === "markdown" &&
      (splitLine || (this.split.isConnectedTo(doc.el, source.el) && !this.sync.isAhead(doc.el)));
    const side = from === "markdown" || readSource ? "source" : "doc";
    const before = from === "document" ? area : panes[side].el;
    // Keep the original passage across a round trip. A shorter view can only
    // scroll to its end, and even an unclamped scroll rounds to whole pixels.
    let place = this.unmoved() ? this.held?.place : null;
    this.forget();
    if (!place) {
      const { natural, above } = this.split.withoutSpace(side, before.scrollTop);
      const passage = before.scrollTop === 0 ? null : passageAt(natural, heights(panes[side], side, before), source.blocks, doc.blocks);
      const line = side === "source" && passage ? splitLine ?? source.blocks.lineAtTop?.() : undefined;
      place = { passage, above, splitSide: side, line };
    }

    return () => this.restore(area, panes, to, place);
  }

  private restore(area: HTMLElement, panes: Record<Side, Pane>, to: EditorLayout, place: Place): void {
    const { passage, above } = place;
    const target = to === "split" ? place.splitSide : to === "markdown" ? "source" : "doc";
    const pane = panes[target];
    const scroller = to === "document" ? area : pane.el;
    if (to !== "split" && passage?.start) pane.blocks.reveal?.(passage.start[target]);
    if (to === "split") {
      this.split.heldSide = target;
      this.split.align();
    }

    // CodeMirror can replace estimates as lines wrap, and images can load
    // later. Follow those changes only until the reader takes over.
    const scrolls: HeldPlace["scrolls"] = new Map();
    const controller = new AbortController();
    let frame: number | null = null;
    const restore = (): void => {
      frame = null;
      const start = passage?.start?.source;
      let line = target === "source" ? place.line : undefined;
      if (target === "source" && !line && start !== undefined) {
        // A block in a folded section shows as the section's heading.
        const row = pane.blocks.rowOf?.(start);
        if (row && row.at !== start) line = { at: row.at, fraction: 0 };
      }
      const natural = line
        ? (pane.blocks.measure([{ at: line.at, text: false }], true)?.tops[0] ?? NaN) + line.fraction * (pane.blocks.rowOf?.(line.at)?.height ?? 0)
        : passage ? heightAt(passage, heights(pane, target, scroller)) : 0;
      const top = passage ? this.split.withSpace(target, natural, above) : 0;
      if (!Number.isFinite(top)) return this.forget();
      for (const el of to === "split" ? [panes.doc.el, panes.source.el] : [scroller]) {
        this.sync.scrollQuietly(el, top);
        scrolls.set(el, { top: el.scrollTop, height: el.scrollHeight, width: el.clientWidth });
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
    this.held = { place, scrolls, stop };
    restore();
    schedule();
  }
}
