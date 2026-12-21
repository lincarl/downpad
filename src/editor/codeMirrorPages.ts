import { EditorSelection, countColumn, findColumn, type Extension } from "@codemirror/state";
import { BlockType, EditorView, keymap, type BlockInfo, type Command } from "@codemirror/view";
import { clamp, middle, pageTurner, type Box } from "./pageKeys";

/** The caret at `pos` in viewport coordinates, estimated where CodeMirror has
 *  not drawn the line. */
export function codeMirrorCaret(view: EditorView, pos: number, side?: -1 | 1): Box {
  const drawn = view.coordsAtPos(pos, side);
  if (drawn) return drawn;
  const { left } = view.contentDOM.getBoundingClientRect();
  const top = view.documentTop + view.lineBlockAt(pos).top;
  return { left, right: left, top, bottom: top + view.defaultLineHeight };
}

/** The position nearest a point in the viewport, right after a scroll too. */
export function codeMirrorPosition(view: EditorView, point: { x: number; y: number }): Place {
  // CodeMirror draws the lines scrolled into view a frame later, and until
  // then only estimates positions there. Asking for a measurement makes the
  // lookup draw them first.
  view.requestMeasure();
  return view.posAndSideAtCoords(point, false);
}

interface Place {
  pos: number;
  assoc: -1 | 1;
}

/** Where a cursor is, its height below the top of its line's block and the
 *  column it keeps, both in pixels. */
interface CursorStart {
  below: number;
  column: number;
}

/** What tells where characters are in a line that CodeMirror has not drawn, as
 *  the source and code are monospaced. `posAndSideAtCoords` and
 *  `moveVertically` put a cursor in the wrong column there. */
function undrawnLine(view: EditorView, line: BlockInfo) {
  const drawn = view.contentDOM.querySelector(".cm-line");
  const style = drawn && getComputedStyle(drawn);
  const inset = parseFloat(style?.paddingLeft ?? "") || 0;
  const width = view.contentDOM.clientWidth - inset - (parseFloat(style?.paddingRight ?? "") || 0);
  // Space above the line for the split's alignment is part of its block.
  const text = Array.isArray(line.type) ? (line.type as BlockInfo[]).find((part) => part.type === BlockType.Text) ?? line : line;
  const wraps = view.lineWrapping && text.height > view.defaultLineHeight * 1.5;
  return { inset, top: text.top, perRow: wraps ? Math.max(1, Math.floor(width / view.defaultCharacterWidth)) : Number.MAX_SAFE_INTEGER };
}

/** Where each cursor starts, for `movedSelection`, or nothing for one cursor. */
export function cursorStarts(view: EditorView): CursorStart[] {
  const { ranges } = view.state.selection;
  if (ranges.length === 1) return [];
  const { left } = view.contentDOM.getBoundingClientRect();
  return ranges.map(({ head, assoc, goalColumn }) => {
    const line = view.lineBlockAt(head);
    const caret = view.coordsAtPos(head, assoc < 0 ? -1 : 1);
    if (caret) return { below: middle(caret) - view.documentTop - line.top, column: goalColumn ?? caret.left - left };
    const { inset, top, perRow } = undrawnLine(view, line);
    const characters = countColumn(view.state.sliceDoc(line.from, head), view.state.tabSize);
    return {
      below: top - line.top + (Math.floor(characters / perRow) + 0.5) * view.defaultLineHeight,
      column: goalColumn ?? inset + (characters % perRow) * view.defaultCharacterWidth,
    };
  });
}

/** The place in `column` at a height in the text. */
function placeAt(view: EditorView, height: number, column: number): Place {
  const line = view.lineBlockAtHeight(height);
  const drawn = view.viewport.from < line.to && view.viewport.to > line.from;
  if (drawn || height < 0 || height > line.bottom) {
    return view.posAndSideAtCoords({ x: view.contentDOM.getBoundingClientRect().left + column, y: view.documentTop + height }, false);
  }
  const { inset, top, perRow } = undrawnLine(view, line);
  const content = view.state.sliceDoc(line.from, line.to);
  const { tabSize } = view.state;
  const lastRow = Math.max(0, Math.ceil(countColumn(content, tabSize) / perRow) - 1);
  const row = clamp(Math.floor((height - top) / view.defaultLineHeight), 0, lastRow);
  const characters = clamp(Math.round((column - inset) / view.defaultCharacterWidth), 0, perRow);
  return { pos: line.from + findColumn(content, row * perRow + characters, tabSize), assoc: 1 };
}

/** The selection once the main cursor has moved to `place`, or with `extend`
 *  its range has been extended there. Every other cursor moves down by
 *  `distance` from its own start and keeps its column, up to the start or end
 *  of the text. */
export function movedSelection(view: EditorView, place: Place, extend: boolean, starts: readonly CursorStart[], distance: number): EditorSelection {
  const { ranges, mainIndex } = view.state.selection;
  if (starts.length) view.requestMeasure();
  const moved = ranges.map((range, index) => {
    const start = index === mainIndex ? undefined : starts[index];
    const { pos, assoc } = start ? placeAt(view, view.lineBlockAt(range.head).top + start.below + distance, start.column) : place;
    return extend
      ? EditorSelection.range(range.anchor, pos, start?.column, undefined, assoc)
      : EditorSelection.cursor(pos, assoc, undefined, start?.column);
  });
  return EditorSelection.create(moved, mainIndex);
}

/** Page Up and Page Down, alone and with Shift, in a CodeMirror editor that an
 *  element around it scrolls. CodeMirror's own keys go by the height of the
 *  window there. Goes before CodeMirror's keymap, and each editor needs its
 *  own. */
export function codeMirrorPages(): Extension {
  let turnPage: ReturnType<typeof pageTurner> | null = null;
  const turn = (forward: boolean, extend: boolean): Command => (view) => {
    turnPage ??= pageTurner({
      element: view.dom,
      selection: () => view.state.selection,
      caret: () => {
        const { head, assoc } = view.state.selection.main;
        return codeMirrorCaret(view, head, assoc < 0 ? -1 : 1);
      },
      text: () => ({ top: view.documentTop, bottom: view.documentTop + view.lineBlockAt(view.state.doc.length).bottom }),
      startMove: () => {
        const starts = cursorStarts(view);
        return (target, extend, distance) => {
          const place: Place =
            target === "start" ? { pos: 0, assoc: 1 }
            : target === "end" ? { pos: view.state.doc.length, assoc: -1 }
            : codeMirrorPosition(view, target);
          view.dispatch({ selection: movedSelection(view, place, extend, starts, distance), userEvent: "select" });
        };
      },
    });
    return turnPage(forward, extend);
  };
  return keymap.of([
    { key: "PageDown", run: turn(true, false), shift: turn(true, true) },
    { key: "PageUp", run: turn(false, false), shift: turn(false, true) },
  ]);
}
