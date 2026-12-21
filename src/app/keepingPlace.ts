// Keeps a document where it is scrolled while its editors are built again
// (design, Git).

import type { Node as ProseNode } from "@milkdown/kit/prose/model";
import type { EditorHost } from "../editor/EditorHost";
import { blocksOf } from "../editor/wysiwyg/offscreenBlocks";
import type { Store } from "../state/store";

/** The part of a document that shows while the editor area scrolls it. New
 *  editors only estimate the heights of blocks off screen (offscreenBlocks.ts),
 *  so the same distance from the top can be another part of the document there. */
interface ShownPart {
  doc: ProseNode;
  /** The blocks on screen from the top down, and how far below the top of the
   *  editor area each starts. */
  blocks: readonly { index: number; offset: number }[];
}

/** Where the editor area and each pane shown in it are scrolled. */
export interface Place {
  tops: ReadonlyMap<string, number>;
  shown: ShownPart | null;
}

const panes = (editorArea: HTMLElement): HTMLElement[] =>
  [editorArea, ...editorArea.querySelectorAll<HTMLElement>(".editor-pane:not([hidden])")];
const part = (editorArea: HTMLElement, element: HTMLElement): string =>
  element === editorArea ? "area" : element.classList.contains("editor-pane-raw") ? "raw" : "wysiwyg";

const shownDocument = (editorArea: HTMLElement): ReturnType<typeof blocksOf> => {
  const editor = editorArea.querySelector(".editor-pane-wysiwyg:not([hidden]) .ProseMirror");
  return editor ? blocksOf(editor) : undefined;
};

function shownPart(editorArea: HTMLElement): ShownPart | null {
  const shown = shownDocument(editorArea);
  if (!shown || editorArea.scrollTop === 0) return null;
  const { top, bottom } = editorArea.getBoundingClientRect();
  const blocks = [...shown.blocks()].flatMap(([block], index) => {
    const box = block.getBoundingClientRect();
    return box.bottom > top && box.top < bottom ? [{ index, offset: box.top - top }] : [];
  });
  return { doc: shown.doc, blocks };
}

/** Whether two blocks say the same, or neither is there. Each editor has a
 *  schema of its own, so their nodes are never equal. */
function sameBlock(a: ProseNode | null, b: ProseNode | null): boolean {
  if (!a || !b) return a === b;
  if (a.type.name !== b.type.name || a.nodeSize !== b.nodeSize || a.textContent !== b.textContent) return false;
  // Only their attributes tell images apart.
  return a.textContent !== "" || JSON.stringify(a.attrs) === JSON.stringify(b.attrs);
}

/** Which of `blocks`, taken in `before`, to hold in place, and its index in
 *  `after`: a block between the same neighbours, or else one with the same
 *  text, or else the one that took the place of the block at the top. */
export function heldBlock(before: ProseNode, after: ProseNode, blocks: ShownPart["blocks"]): { index: number; offset: number } | null {
  const [first] = blocks;
  if (!first || before === after) return first ?? null;
  const same = (index: number, at: number): boolean => sameBlock(before.maybeChild(index), after.maybeChild(at));
  const nearest = (index: number, fits: (at: number) => boolean): number | undefined => {
    for (let away = 0; away < Math.max(index + 1, after.childCount - index); away += 1) {
      const found = [index - away, index + away].find((at) => at >= 0 && at < after.childCount && fits(at));
      if (found !== undefined) return found;
    }
    return undefined;
  };
  for (const { index, offset } of blocks) {
    const at = nearest(index, (at) => same(index, at) && same(index - 1, at - 1) && same(index + 1, at + 1));
    if (at !== undefined) return { index: at, offset };
  }
  for (const { index, offset } of blocks) {
    const at = before.child(index).textContent ? nearest(index, (at) => same(index, at)) : undefined;
    if (at !== undefined) return { index: at, offset };
  }
  const { type } = before.child(first.index);
  const at = nearest(first.index, (at) => after.child(at).type.name === type.name && (same(first.index - 1, at - 1) || same(first.index + 1, at + 1)));
  return { index: at ?? Math.min(first.index, after.childCount - 1), offset: first.offset };
}

/** Scroll to the part of the document that showed. */
function restorePart(editorArea: HTMLElement, { doc, blocks }: ShownPart): void {
  const shown = shownDocument(editorArea);
  const held = shown && heldBlock(doc, shown.doc, blocks);
  const block = held && [...shown.blocks()][held.index]?.[0];
  if (!block) return;
  // A place deep in a table can lie below the table's estimated height.
  shown.show(block);
  editorArea.scrollTop += block.getBoundingClientRect().top - editorArea.getBoundingClientRect().top - held.offset;
}

/** Where the editor area and its panes are scrolled now. A hidden area, as
 *  behind the Recent view, measures as not scrolled. */
export function capturePlace(editorArea: HTMLElement): Place {
  return {
    tops: new Map(panes(editorArea).map((element) => [part(editorArea, element), element.scrollTop])),
    shown: shownPart(editorArea),
  };
}

/** Scroll the editor area and the panes it shows now to `place`, and once
 *  more in the next frame, as a new document view can still grow then while
 *  its images and diagrams take their place. `still` can call the second
 *  scroll off. */
export function restorePlace(editorArea: HTMLElement, place: Place, still: () => boolean = () => true): void {
  const restore = (): void => {
    if (!still()) return;
    for (const element of panes(editorArea)) {
      const top = place.tops.get(part(editorArea, element));
      if (top !== undefined) element.scrollTop = top;
    }
    if (place.shown) restorePart(editorArea, place.shown);
  };
  restore();
  requestAnimationFrame(restore);
}

/** Where the documents were scrolled that the Recent view came to the front
 *  over. A hidden editor area can be neither measured nor scrolled, so a
 *  document's place is taken as the Recent view comes, and put back the next
 *  time the document shows, also after another tab was in front, and also in
 *  editors built meanwhile, as when Get latest replaced the document. Editors
 *  that were not rebuilt are at that place already. */
export class PlacesBehindRecent {
  private readonly places = new Map<string, Place>();

  /** The Recent view comes to the front: take the place of the tab whose
   *  editors the area shows, and forget the tabs that are closed by now. The
   *  editors' tab comes from `host`, since the store's tab in front is ahead
   *  of it while that tab's editors are built. */
  take(editorArea: HTMLElement, host: Pick<EditorHost, "shownTabId">, store: Pick<Store, "get">): void {
    const { tabs } = store.get();
    for (const tab of this.places.keys()) {
      if (!tabs.some((open) => open.id === tab)) this.places.delete(tab);
    }
    const shown = host.shownTabId;
    if (shown !== null) this.places.set(shown, capturePlace(editorArea));
  }

  /** The document of `tab` shows: put the place back that was taken for it,
   *  once. `inFront` tells the tab in front in the next frame. */
  giveBack(editorArea: HTMLElement, tab: string | null, inFront: () => string | null): void {
    const place = tab === null ? undefined : this.places.get(tab);
    if (tab === null || !place) return;
    this.places.delete(tab);
    restorePlace(editorArea, place, () => inFront() === tab);
  }
}

/** Run a reload of the document in front and scroll its new editors to where
 *  the old ones were, so a document that Get latest changed stays in place.
 *  `inFront` tells the tab in front. If another tab is in front once the
 *  reload ends, as when the user showed it meanwhile, nothing is scrolled,
 *  since the panes are that tab's then. */
export async function keepingPlace(editorArea: HTMLElement, inFront: () => string | null, reload: () => Promise<void>): Promise<void> {
  const tab = inFront();
  const before = capturePlace(editorArea);
  await reload();
  restorePlace(editorArea, before, () => inFront() === tab);
}
