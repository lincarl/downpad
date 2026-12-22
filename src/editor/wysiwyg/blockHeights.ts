import type { Node as ProseNode } from "@milkdown/kit/prose/model";

/** What the height of a block depends on besides its content. */
export interface PageMetrics {
  /** The width of the text column in pixels. */
  column: number;
  /** The document text size as a factor of 16px. */
  scale: number;
  /** The average width of a character of body text in pixels. */
  character: number;
}

/** The sizes below are those of Crepe's theme and app.css. All but the line
 *  heights stay the same at every text size. */
const LINE = 24;
const PARAGRAPH_PADDING = 8;
const LIST_INDENT = 34;
const QUOTE_INDENT = 40;
/** A cell's side padding and one border. */
const CELL_SIDES = 33;
/** A row's cell padding, paragraph padding and one border. */
const ROW_EDGES = 17;
const CODE_LINE = 21;
const CODE_PADDING = 36;

/** How many lines `characters` take in `width`. Words do not break, so lines
 *  that wrap leave some of the width unused. */
function wrapped(characters: number, character: number, width: number): number {
  if (characters * character <= width) return 1;
  return Math.max(2, Math.ceil((characters * character) / Math.max(width - 2 * character, character)));
}

/** The widths of the text in the columns of a table with automatic layout.
 *  Each column gets its longest word, and the room left goes to the columns in
 *  proportion to how much wider their longest cell is. */
function columnWidths(rows: readonly (readonly string[])[], { column, character }: PageMetrics): number[] {
  const longestCell: number[] = [];
  const longestWord: number[] = [];
  for (const row of rows) {
    row.forEach((text, index) => {
      longestCell[index] = Math.max(longestCell[index] ?? 0, text.length);
      for (const word of text.split(/\s+/)) longestWord[index] = Math.max(longestWord[index] ?? 0, word.length);
    });
  }
  const total = (lengths: number[]): number => lengths.reduce((sum, length) => sum + length, 0) * character;
  const least = total(longestWord);
  const most = total(longestCell);
  const room = column - longestCell.length * CELL_SIDES;
  const share = most > least ? Math.min(1, Math.max(0, (room - least) / (most - least))) : 1;
  return longestWord.map((word, index) => (word + (longestCell[index]! - word) * share) * character);
}

function tableHeight(table: ProseNode, page: PageMetrics): number {
  const rows = table.children.map((row) => row.children.map((cell) => cell.textContent));
  const widths = columnWidths(rows, page);
  return rows.reduce((height, row) => {
    // Half a pixel keeps a rounding error from wrapping a column's longest cell.
    const lines = row.map((text, index) => wrapped(text.length, page.character, widths[index]! + 0.5));
    return height + ROW_EDGES + LINE * page.scale * Math.max(1, ...lines);
  }, 1);
}

/** About how tall a block of the document is on `page`, without the space
 *  around it. Headings, images and formulas count as text. */
export function estimatedHeight(node: ProseNode, page: PageMetrics): number {
  const { name } = node.type;
  if (name === "table") return tableHeight(node, page);
  if (name === "code_block") return CODE_PADDING + CODE_LINE * node.textContent.split("\n").length;
  if (node.isTextblock || node.isLeaf) {
    return PARAGRAPH_PADDING + LINE * page.scale * wrapped(node.textContent.length, page.character, page.column);
  }
  const indent = name === "bullet_list" || name === "ordered_list" ? LIST_INDENT : name === "blockquote" ? QUOTE_INDENT : 0;
  const inside = { ...page, column: page.column - indent };
  return node.children.reduce((height, child) => height + estimatedHeight(child, inside), 0);
}
