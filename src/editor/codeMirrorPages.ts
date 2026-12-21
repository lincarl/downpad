import { EditorSelection, type Extension } from "@codemirror/state";
import { EditorView, keymap, type Command } from "@codemirror/view";
import { middle, pageTurner, type Box } from "./pageKeys";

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
export function codeMirrorPosition(view: EditorView, point: { x: number; y: number }): { pos: number; assoc: -1 | 1 } {
  // CodeMirror draws the lines scrolled into view a frame later, and until
  // then only estimates positions there. Asking for a measurement makes the
  // lookup draw them first.
  view.requestMeasure();
  return view.posAndSideAtCoords(point, false);
}

/** The selection once the main cursor has moved to `place`, or with `extend`
 *  its range has been extended there. The other cursors move as far down or up
 *  as the main one and keep their columns, so they keep their distances. */
export function movedSelection(view: EditorView, place: { pos: number; assoc: -1 | 1 }, extend: boolean): EditorSelection {
  const { ranges, main, mainIndex } = view.state.selection;
  const caretOf = (head: number, assoc: number): Box => codeMirrorCaret(view, head, assoc < 0 ? -1 : 1);
  const distance = middle(caretOf(place.pos, place.assoc)) - middle(caretOf(main.head, main.assoc));
  const { left } = view.contentDOM.getBoundingClientRect();
  const moved = ranges.map((range) => {
    const caret = caretOf(range.head, range.assoc);
    const column = range.goalColumn ?? caret.left - left;
    const { pos, assoc } = range === main ? place : view.posAndSideAtCoords({ x: left + column, y: middle(caret) + distance }, false);
    const goal = range === main ? undefined : column;
    return extend ? EditorSelection.range(range.anchor, pos, goal, undefined, assoc) : EditorSelection.cursor(pos, assoc, undefined, goal);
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
      moveTo: (target, extend) => {
        const place =
          target === "start" ? { pos: 0, assoc: 1 as const }
          : target === "end" ? { pos: view.state.doc.length, assoc: -1 as const }
          : codeMirrorPosition(view, target);
        view.dispatch({ selection: movedSelection(view, place, extend), userEvent: "select" });
      },
    });
    return turnPage(forward, extend);
  };
  return keymap.of([
    { key: "PageDown", run: turn(true, false), shift: turn(true, true) },
    { key: "PageUp", run: turn(false, false), shift: turn(false, true) },
  ]);
}
