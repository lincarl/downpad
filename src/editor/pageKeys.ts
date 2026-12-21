/** A box in viewport coordinates. */
export interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** Where Page Up or Page Down puts the caret, a point in viewport coordinates
 *  or an edge of the text. */
export type PageTarget = { x: number; y: number } | "start" | "end";

/** An editor that an element around it scrolls. */
export interface PagedEditor {
  element: HTMLElement;
  /** The selection as an object that is replaced whenever it changes. */
  selection: () => object;
  /** The caret, or the block or cell at the moving end of a selection that is
   *  not text. */
  caret: () => Box;
  /** The heights at which the text starts and ends. */
  text: () => { top: number; bottom: number };
  /** Called before the view scrolls. Returns the function that then puts the
   *  caret at `target`, or with `extend` the moving end of the selection,
   *  without scrolling, and moves any other cursors down by `distance`. */
  startMove: () => (target: PageTarget, extend: boolean, distance: number) => void;
}

const MAC = typeof navigator !== "undefined" && /Mac/.test(navigator.platform);
/** How far inside the view's top and bottom edges the caret aims, so its line
 *  is not cut off there. */
const INSET = 24;

/** How far one page scrolls a view of `height`, as Chromium pages. */
export function pageStep(height: number, mac = MAC): number {
  return Math.max(1, Math.floor(Math.max(height * 0.875, mac ? height - 40 : 0)));
}

/** The height of the middle of `box`. */
export const middle = ({ top, bottom }: Box): number => (top + bottom) / 2;

export const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));

/** The nearest ancestor of `element` that scrolls vertically when its content
 *  is taller, also while it is not. */
function scrollerOf(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(node).overflowY)) return node;
  }
  return null;
}

/** Scroll `area` sideways until the caret shows, if it lies outside. `covered`
 *  is the width at the left edge that something in front of the text takes. */
export function scrollSidewaysTo(area: HTMLElement, caret: Box, covered = 0): void {
  const left = area.getBoundingClientRect().left + area.clientLeft;
  const right = left + area.clientWidth;
  if (caret.right < left + covered) area.scrollLeft += caret.left - left - covered - INSET;
  else if (caret.left > right) area.scrollLeft += caret.right - right + INSET;
}

/** The page that `event` turns, or null when it is not Page Up or Page Down,
 *  alone or with Shift. */
export function pageKey(event: KeyboardEvent): { forward: boolean; extend: boolean } | null {
  if (event.key !== "PageDown" && event.key !== "PageUp") return null;
  if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return null;
  return { forward: event.key === "PageDown", extend: event.shiftKey };
}

/** Returns a function that turns one page of `editor`. It scrolls the view by
 *  `pageStep` and puts the caret at the same place on the screen. Where the
 *  view cannot scroll that far, the caret moves on by the rest, up to the
 *  start or end of the text. A caret out of view counts as at the nearest
 *  edge, so the page turns from what the user sees. The function returns
 *  false when nothing scrolls the editor. */
export function pageTurner(editor: PagedEditor): (forward: boolean, extend: boolean) => boolean {
  // Without this, each page would start from where the last one's line let the
  // caret go, and a short line or a tall image would move it for good.
  let aimed: { selection: object; dx: number; dy: number } | null = null;
  return (forward, extend) => {
    const area = scrollerOf(editor.element);
    if (!area) return false;
    const height = area.clientHeight;
    const box = area.getBoundingClientRect();
    const top = box.top + area.clientTop;
    const bottom = top + height;
    const left = box.left + area.clientLeft;
    const right = left + area.clientWidth;

    const start = editor.caret();
    const { dx, dy } = aimed?.selection === editor.selection() ? aimed : { dx: 0, dy: 0 };
    const inset = Math.min(INSET, height / 2);
    const x = clamp(start.left + dx, left + 1, right - 1);
    const y = clamp(middle(start) + dy, top + inset, bottom - inset);

    const moveTo = editor.startMove();

    const step = pageStep(height);
    const distance = forward ? step : -step;
    // How far the aim lies from the caret's line. The other cursors take it
    // along to pass as many lines as the caret does.
    const offset = middle(start) >= top && middle(start) <= bottom ? y - middle(start) : dy;
    const before = area.scrollTop;
    area.scrollTop = before + distance;
    const aim = y + distance - (area.scrollTop - before);
    const text = editor.text();
    const target = aim < Math.max(top, text.top) ? "start" : aim > Math.min(bottom, text.bottom) ? "end" : { x, y: aim };
    moveTo(target, extend, distance + offset);

    let caret = editor.caret();
    const cutOff = caret.top < top ? caret.top - top : Math.max(caret.bottom - bottom, 0);
    // Scrolling on by more than the overlap of two pages would skip content,
    // and a selected image need not show whole.
    if (Math.max(Math.abs(cutOff), caret.bottom - caret.top) < height - step) area.scrollTop += cutOff;
    scrollSidewaysTo(area, caret);
    caret = editor.caret();
    aimed = { selection: editor.selection(), dx: x - caret.left, dy: typeof target === "string" ? 0 : aim - middle(caret) };
    return true;
  };
}
