// Keeps a document where it is scrolled while its editors are built again
// (design, Git).

import type { Node as ProseNode } from "@milkdown/kit/prose/model";
import type { EditorHost } from "../editor/EditorHost";
import { blocksOf } from "../editor/wysiwyg/offscreenBlocks";
import type { Store } from "../state/store";

/** What a block says, without its node, which would keep the whole document and
 *  its editor in memory. */
interface BlockText {
  type: string;
  size: number;
  text: string;
  /** The attributes of a block without text, which tell images apart. */
  attrs: string;
}

/** A block on screen, how far below the top of the editor area it starts, and
 *  the blocks beside it. */
interface ShownBlock {
  index: number;
  offset: number;
  block: BlockText;
  above: BlockText | null;
  below: BlockText | null;
}

/** Where the editor area and each pane shown in it are scrolled. */
export interface Place {
  tops: ReadonlyMap<string, number>;
  /** The blocks on screen from the top down, while the editor area scrolls the
   *  document. New editors only estimate the heights of blocks off screen
   *  (offscreenBlocks.ts), so the same distance from the top can be another
   *  part of the document there. */
  shown: readonly ShownBlock[];
}

const panes = (editorArea: HTMLElement): HTMLElement[] =>
  [editorArea, ...editorArea.querySelectorAll<HTMLElement>(".editor-pane:not([hidden])")];
const part = (editorArea: HTMLElement, element: HTMLElement): string =>
  element === editorArea ? "area" : element.classList.contains("editor-pane-raw") ? "raw" : "wysiwyg";

const shownDocument = (editorArea: HTMLElement): ReturnType<typeof blocksOf> => {
  const editor = editorArea.querySelector(".editor-pane-wysiwyg:not([hidden]) .ProseMirror");
  return editor ? blocksOf(editor) : undefined;
};

const blockText = (node: ProseNode): BlockText => ({
  type: node.type.name,
  size: node.nodeSize,
  text: node.textContent,
  attrs: node.textContent ? "" : JSON.stringify(node.attrs),
});

/** The block of `doc` at `index`, which starts `offset` below the top. */
export function shownBlock(doc: ProseNode, index: number, offset: number): ShownBlock {
  const beside = (at: number): BlockText | null => {
    const node = doc.maybeChild(at);
    return node && blockText(node);
  };
  return { index, offset, block: blockText(doc.child(index)), above: beside(index - 1), below: beside(index + 1) };
}

function shownBlocks(editorArea: HTMLElement): ShownBlock[] {
  const shown = shownDocument(editorArea);
  if (!shown || editorArea.scrollTop === 0) return [];
  const { top, bottom } = editorArea.getBoundingClientRect();
  return [...shown.blocks()].flatMap(([element], index) => {
    const box = element.getBoundingClientRect();
    return box.bottom > top && box.top < bottom ? [shownBlock(shown.doc, index, box.top - top)] : [];
  });
}

/** Whether `node` still says `block`, or neither is there. */
function saysSame(block: BlockText | null, node: ProseNode | null): boolean {
  if (!block || !node) return block === node;
  if (block.type !== node.type.name || block.size !== node.nodeSize || block.text !== node.textContent) return false;
  return block.text !== "" || block.attrs === JSON.stringify(node.attrs);
}

/** Which of `blocks` to hold in place, and its index in `doc`: the topmost one
 *  that is the only block of `doc` that says the same, or that has a neighbour
 *  it had before. Of several such blocks it is the nearest, first among those
 *  with both neighbours. When none is found, it is the block that took the
 *  place of the first. */
export function heldBlock(blocks: readonly ShownBlock[], doc: ProseNode): { index: number; offset: number } | null {
  const [first] = blocks;
  if (!first) return null;
  const byDistance = (index: number): number[] => [...Array(doc.childCount).keys()].sort((a, b) => Math.abs(a - index) - Math.abs(b - index));
  const neighbours = ({ above, below }: ShownBlock, at: number): number =>
    Number(saysSame(above, doc.maybeChild(at - 1))) + Number(saysSame(below, doc.maybeChild(at + 1)));
  for (const shown of blocks) {
    const alike = byDistance(shown.index).filter((at) => saysSame(shown.block, doc.child(at)));
    const at = alike.length === 1 ? alike[0] : alike.find((at) => neighbours(shown, at) === 2) ?? alike.find((at) => neighbours(shown, at) === 1);
    if (at !== undefined) return { index: at, offset: shown.offset };
  }
  const at = byDistance(first.index).find((at) => doc.child(at).type.name === first.block.type && neighbours(first, at) > 0);
  return { index: at ?? Math.min(first.index, doc.childCount - 1), offset: first.offset };
}

/** Scroll to the blocks that showed. */
function restoreShown(editorArea: HTMLElement, blocks: readonly ShownBlock[]): void {
  const shown = shownDocument(editorArea);
  const held = shown && heldBlock(blocks, shown.doc);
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
    shown: shownBlocks(editorArea),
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
    restoreShown(editorArea, place.shown);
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

  /** Restore only in the same view. In another view the editor host has
   *  already found the passage, and the old scroll positions would move it. */
  giveBack(editorArea: HTMLElement, tab: string | null, inFront: () => string | null): void {
    const place = tab === null ? undefined : this.places.get(tab);
    if (tab === null || !place) return;
    this.places.delete(tab);
    restorePlace(editorArea, place, () => {
      if (inFront() !== tab) return false;
      const visible = panes(editorArea);
      return visible.length === place.tops.size && visible.every((el) => place.tops.has(part(editorArea, el)));
    });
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
