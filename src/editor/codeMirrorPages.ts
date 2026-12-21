import { EditorSelection, type Extension } from "@codemirror/state";
import { EditorView, keymap, type Command } from "@codemirror/view";
import { pageTurner, type Box } from "./pageKeys";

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

/** Whether `view` has several cursors or selections, which are left to
 *  CodeMirror's own page keys. */
export const hasSeveralCursors = (view: EditorView): boolean => view.state.selection.ranges.length > 1;

/** Page Up and Page Down, alone and with Shift, for a single cursor in a
 *  CodeMirror editor that an element around it scrolls. CodeMirror's own keys
 *  go by the height of the window there. Goes before CodeMirror's keymap, and
 *  each editor needs its own. */
export function codeMirrorPages(): Extension {
  let turnPage: ReturnType<typeof pageTurner> | null = null;
  const turn = (forward: boolean, extend: boolean): Command => (view) => {
    if (hasSeveralCursors(view)) return false;
    turnPage ??= pageTurner({
      element: view.dom,
      selection: () => view.state.selection,
      caret: () => {
        const { head, assoc } = view.state.selection.main;
        return codeMirrorCaret(view, head, assoc < 0 ? -1 : 1);
      },
      text: () => ({ top: view.documentTop, bottom: view.documentTop + view.lineBlockAt(view.state.doc.length).bottom }),
      moveTo: (target, extend) => {
        const { pos, assoc } =
          target === "start" ? { pos: 0, assoc: 1 } : target === "end" ? { pos: view.state.doc.length, assoc: -1 } : codeMirrorPosition(view, target);
        const selection = extend ? EditorSelection.range(view.state.selection.main.anchor, pos) : EditorSelection.cursor(pos, assoc);
        view.dispatch({ selection, userEvent: "select" });
      },
    });
    return turnPage(forward, extend);
  };
  return keymap.of([
    { key: "PageDown", run: turn(true, false), shift: turn(true, true) },
    { key: "PageUp", run: turn(false, false), shift: turn(false, true) },
  ]);
}
