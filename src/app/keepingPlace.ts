// Keeps a document where it is scrolled while its editors are built again
// (design, Git).

import type { EditorHost } from "../editor/EditorHost";
import type { Store } from "../state/store";

/** A block of the document that shows, and how far below the top of the editor
 *  area it starts. */
interface ShownBlock {
  index: number;
  text: string;
  offset: number;
}

/** Where the editor area and each pane shown in it are scrolled. */
export interface Place {
  tops: ReadonlyMap<string, number>;
  /** The blocks that show while the editor area scrolls the document, from the
   *  top down. New editors only estimate the heights of blocks off screen
   *  (offscreenBlocks.ts), so the same distance from the top can be another
   *  part of the document there. */
  blocks: readonly ShownBlock[];
}

const panes = (editorArea: HTMLElement): HTMLElement[] =>
  [editorArea, ...editorArea.querySelectorAll<HTMLElement>(".editor-pane:not([hidden])")];
const part = (editorArea: HTMLElement, element: HTMLElement): string =>
  element === editorArea ? "area" : element.classList.contains("editor-pane-raw") ? "raw" : "wysiwyg";

const documentBlocks = (editorArea: HTMLElement): Element[] =>
  [...editorArea.querySelectorAll(".editor-pane-wysiwyg:not([hidden]) .ProseMirror > :not(.prosemirror-virtual-cursor)")];

function shownBlocks(editorArea: HTMLElement): ShownBlock[] {
  if (editorArea.scrollTop === 0) return [];
  const { top, bottom } = editorArea.getBoundingClientRect();
  return documentBlocks(editorArea).flatMap((block, index) => {
    const box = block.getBoundingClientRect();
    return box.bottom > top && box.top < bottom ? [{ index, text: block.textContent, offset: box.top - top }] : [];
  });
}

/** The place's topmost block that the document still has, or the one nearest
 *  to where it was when several have its text. */
function findBlock(editorArea: HTMLElement, shown: readonly ShownBlock[]): { block: Element; offset: number } | null {
  const blocks = documentBlocks(editorArea);
  for (const { index, text, offset } of shown) {
    for (let away = 0; away < Math.max(index + 1, blocks.length - index); away += 1) {
      const block = [blocks[index - away], blocks[index + away]].find((candidate) => candidate?.textContent === text);
      if (block) return { block, offset };
    }
  }
  return null;
}

/** Where the editor area and its panes are scrolled now. A hidden area, as
 *  behind the Recent view, measures as not scrolled. */
export function capturePlace(editorArea: HTMLElement): Place {
  return {
    tops: new Map(panes(editorArea).map((element) => [part(editorArea, element), element.scrollTop])),
    blocks: shownBlocks(editorArea),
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
    const found = findBlock(editorArea, place.blocks);
    if (found) editorArea.scrollTop += found.block.getBoundingClientRect().top - editorArea.getBoundingClientRect().top - found.offset;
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
