import type { EditorSelection } from "@codemirror/state";
import { EditorView as CodeMirror } from "@codemirror/view";
import type { ResolvedPos } from "@milkdown/kit/prose/model";
import { NodeSelection, Plugin, Selection, TextSelection, type EditorState } from "@milkdown/kit/prose/state";
import { CellSelection, TableMap, cellAround, inSameTable } from "@milkdown/kit/prose/tables";
import type { EditorView } from "@milkdown/kit/prose/view";
import { $prose } from "@milkdown/kit/utils";
import { codeMirrorCaret, codeMirrorPosition, cursorStarts, movedSelection } from "../codeMirrorPages";
import { pageKey, pageTurner, scrollSidewaysTo, type Box, type PagedEditor, type PageTarget } from "../pageKeys";
import { codeMirrorIn } from "./findReveal";
import { nearestBlock, textPosition } from "./nearestBlock";
import { selectedOnClick } from "./shiftClicks";

/** Whether the code of a code block shows, not only its preview. */
const shows = (code: CodeMirror): boolean => code.dom.getClientRects().length > 0;

/** The CodeMirror editor of the code block `$pos` is in, if it is drawn, and
 *  the position where the code starts. */
function codeAround(view: EditorView, $pos: ResolvedPos): { code: CodeMirror; start: number } | null {
  if (!$pos.parent.type.spec.code) return null;
  const code = codeMirrorIn(view.nodeDOM($pos.before()));
  return code && { code, start: $pos.start() };
}

/** The fixed and the moving end of the selection. The document's selection
 *  over code always runs forward, so the code block with focus tells. */
function selectionEnds(view: EditorView): { anchor: number; head: number } {
  const { selection } = view.state;
  const inside = codeAround(view, selection.$head);
  if (!inside?.code.hasFocus) return selection;
  const { anchor, head } = inside.code.state.selection.main;
  return { anchor: inside.start + anchor, head: inside.start + head };
}

function caret(view: EditorView): Box {
  const { selection } = view.state;
  const { head } = selectionEnds(view);
  const { $head } = selection;
  const inside = codeAround(view, $head);
  if (inside && shows(inside.code)) return codeMirrorCaret(inside.code, head - inside.start);
  const block =
    selection instanceof CellSelection ? selection.$headCell.pos
    : selection instanceof NodeSelection ? selection.from
    : $head.parent.type.spec.code ? $head.before()
    : null;
  const dom = block === null ? null : view.nodeDOM(block);
  return dom instanceof HTMLElement ? dom.getBoundingClientRect() : view.coordsAtPos(head);
}

/** The offset at a point in a code block that Crepe has not drawn yet, which
 *  shows its code as plain text. */
function placeholderOffset(view: EditorView, block: number, x: number, y: number): number {
  const found = view.dom.ownerDocument.caretPositionFromPoint?.(x, y);
  return found?.offsetNode instanceof Text && view.nodeDOM(block)?.contains(found.offsetNode) ? found.offset : 0;
}

/** The caret at a point, or the block there that takes no caret. In a code
 *  block whose code is hidden it is at the start (`wholeIfHidden`). */
function selectionAt(view: EditorView, x: number, y: number): Selection {
  const { doc, selection } = view.state;
  const block = nearestBlock(view, x, y);
  if (!block) return selection;
  const { node, pos } = block;
  if (node.type.spec.code) {
    const code = codeMirrorIn(view.nodeDOM(pos));
    const offset =
      !code ? placeholderOffset(view, pos, x, y)
      : shows(code) ? codeMirrorPosition(code, { x, y }).pos
      : 0;
    return TextSelection.create(doc, pos + 1 + offset);
  }
  if (node.isTextblock) return TextSelection.create(doc, textPosition(view, block, x, y));
  return selectedOnClick(node) ? NodeSelection.create(doc, pos) : Selection.near(doc.resolve(pos));
}

/** `selection`, or the whole block when it is in code that is hidden, as when
 *  only a formula or a diagram shows, which the browser cannot put a caret in. */
function wholeIfHidden(view: EditorView, selection: Selection): Selection {
  const inside = codeAround(view, selection.$head);
  return inside && !shows(inside.code) ? NodeSelection.create(view.state.doc, inside.start - 1) : selection;
}

/** Scroll a code block sideways, as its lines do not wrap, until the caret in
 *  it shows beside the line numbers. */
function showCaretInCode(view: EditorView): void {
  const inside = codeAround(view, view.state.selection.$head);
  if (!inside || !shows(inside.code)) return;
  const { code } = inside;
  const covered = code.state.facet(CodeMirror.scrollMargins).map((margins) => margins(code)?.left ?? 0);
  scrollSidewaysTo(code.scrollDOM, caret(view), Math.max(0, ...covered));
}

/** The selection from `anchor` to `head`. From a table cell it covers whole
 *  cells, up to the table's edge when `head` is outside the table, as a drag
 *  does. */
function extendedTo({ doc, selection }: EditorState, anchor: number, head: number): Selection {
  const $anchor = doc.resolve(anchor);
  const $head = doc.resolve(head);
  const $headCell = cellAround($head);
  const $anchorCell = selection instanceof CellSelection ? selection.$anchorCell : cellAround($anchor);
  if ($anchorCell && (selection instanceof CellSelection || $headCell?.pos !== $anchorCell.pos)) {
    if ($headCell && inSameTable($anchorCell, $headCell)) return new CellSelection($anchorCell, $headCell);
    const { map } = TableMap.get($anchorCell.node(-1));
    const edge = map[head > $anchorCell.pos ? map.length - 1 : 0]!;
    return new CellSelection($anchorCell, doc.resolve($anchorCell.start(-1) + edge));
  }
  // prosemirror-tables replaces a text selection into a table that ends at the
  // start of a text block with one of the first text block alone. End it
  // elsewhere, in the cell's text or past the table.
  const forward = head > anchor;
  if (!$headCell || $anchorCell || (forward ? $head : $anchor).parentOffset > 0) return TextSelection.between($anchor, $head);
  if (forward && $head.parent.content.size > 0) return TextSelection.between($anchor, doc.resolve($head.end()));
  const past = Selection.findFrom(doc.resolve(forward ? $headCell.after(-1) : $headCell.before(-1)), forward ? 1 : -1, true);
  return past ? TextSelection.between($anchor, past.$head) : selection;
}

const startMove = (view: EditorView): ReturnType<PagedEditor["startMove"]> => {
  const inside = codeAround(view, view.state.selection.$head);
  const starts = inside?.code.hasFocus ? cursorStarts(inside.code) : [];
  return (target, extend, distance) => moveTo(view, target, extend, (code, pos) => movedSelection(code, { pos, assoc: 1 }, extend, starts, distance));
};

/** Move the caret, or with `extend` the end of the selection. `inCode` gives
 *  the selection of a code block's cursors once the main one is at `pos`. */
function moveTo(view: EditorView, target: PageTarget, extend: boolean, inCode: (code: CodeMirror, pos: number) => EditorSelection): void {
  const { state } = view;
  const { doc, selection } = state;
  const found = wholeIfHidden(
    view,
    target === "start" ? Selection.atStart(doc)
    : target === "end" ? Selection.atEnd(doc)
    : selectionAt(view, target.x, target.y),
  );
  const { anchor } = selectionEnds(view);
  const head = found instanceof NodeSelection && found.from >= anchor ? found.to : found.head;
  const next = extend ? extendedTo(state, anchor, head) : found;
  // ProseMirror passes a selection on to a code block only while the document
  // view itself has focus.
  const inside = codeAround(view, selection.$head);
  if (inside?.code.hasFocus && next instanceof TextSelection && next.$from.start() === inside.start && next.$to.start() === inside.start) {
    inside.code.dispatch({ selection: inCode(inside.code, next.head - inside.start), userEvent: "select" });
  } else if (!next.eq(selection)) {
    view.dispatch(state.tr.setSelection(next));
  }
  showCaretInCode(view);
}

/** Page Up and Page Down, alone and with Shift, in the document view and its
 *  code blocks. Chromium pages by the height of the window, which is taller
 *  than the area that scrolls, and moves the caret's line to the top, so it
 *  skipped content. */
export const pageKeys = $prose(() => {
  let turn: ReturnType<typeof pageTurner> | null = null;
  return new Plugin({
    view: (view) => {
      turn = pageTurner({
        element: view.dom,
        selection: () => view.state.selection,
        caret: () => caret(view),
        text: () => {
          const { top, bottom } = view.dom.getBoundingClientRect();
          const { paddingTop, paddingBottom } = getComputedStyle(view.dom);
          return { top: top + parseFloat(paddingTop), bottom: bottom - parseFloat(paddingBottom) };
        },
        startMove: () => startMove(view),
      });
      // A code block keeps its keys from ProseMirror.
      const keyInCode = (event: KeyboardEvent): void => {
        const page = pageKey(event);
        if (!page || !(event.target instanceof Element) || !event.target.matches(".cm-content") || !turn?.(page.forward, page.extend)) return;
        event.preventDefault();
        event.stopPropagation();
      };
      view.dom.addEventListener("keydown", keyInCode, true);
      return { destroy: () => view.dom.removeEventListener("keydown", keyInCode, true) };
    },
    props: {
      handleKeyDown: (view, event) => {
        const page = pageKey(event);
        if (!page) return false;
        // Read a move of the caret that the browser has not reported yet, as
        // when the key follows End right away.
        view.dom.ownerDocument.dispatchEvent(new Event("selectionchange"));
        return turn?.(page.forward, page.extend) ?? false;
      },
    },
  });
});
