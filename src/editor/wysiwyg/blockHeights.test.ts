import { Schema, type Node as ProseNode } from "@milkdown/kit/prose/model";
import { describe, expect, it } from "vitest";
import { estimatedHeight, type PageMetrics } from "./blockHeights";

/** The node names of Milkdown's schema that the estimate reads. */
const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    text: { group: "inline" },
    paragraph: { group: "block", content: "inline*" },
    blockquote: { group: "block", content: "block+" },
    bullet_list: { group: "block", content: "list_item+" },
    list_item: { content: "block+" },
    table: { group: "block", content: "table_row+" },
    table_row: { content: "table_cell+" },
    table_cell: { content: "paragraph+" },
  },
});

const page: PageMetrics = { column: 900, scale: 1, character: 8 };
const p = (text: string): ProseNode => schema.node("paragraph", null, text ? [schema.text(text)] : []);
const list = (...items: string[]): ProseNode => schema.node("bullet_list", null, items.map((item) => schema.node("list_item", null, [p(item)])));
const table = (...rows: string[][]): ProseNode =>
  schema.node("table", null, rows.map((row) => schema.node("table_row", null, row.map((cell) => schema.node("table_cell", null, [p(cell)])))));
const words = (count: number): string => Array.from({ length: count }, () => "word").join(" ");

// The heights without wrapped lines are those Chromium gave the same blocks in
// the app.
describe("the estimated height of a block", () => {
  it("is exact for tables and lists whose lines do not wrap", () => {
    expect(estimatedHeight(table(...Array.from({ length: 19 }, (_, row) => [`R${row}`, "short"])), page)).toBe(780);
    expect(estimatedHeight(list("one", "two", "three", "four"), page)).toBe(128);
  });

  it("gives a table row the lines of its tallest cell, and wraps only cells that do not fit", () => {
    const short = estimatedHeight(table(["a", "b"], ["c", "d"]), page);
    expect(estimatedHeight(table(["a", "b"], ["c", words(15)]), page)).toBe(short);
    // 200 words are 999 characters, or 7992px of text in a column at most 834px wide.
    const lines = (estimatedHeight(table(["a", "b"], ["c", words(200)]), page) - short) / 24 + 1;
    expect(lines).toBeGreaterThanOrEqual(10);
    expect(lines).toBeLessThanOrEqual(12);
  });

  it("grows with the text size and in a narrower column", () => {
    expect(estimatedHeight(list("one", "two"), { ...page, scale: 1.5, character: 12 })).toBe(88);
    const text = list(words(40), words(40));
    expect(estimatedHeight(text, page)).toBe(112);
    expect(estimatedHeight(text, { ...page, column: 450 })).toBeGreaterThan(112);
  });

  it("counts every block of a quote", () => {
    expect(estimatedHeight(schema.node("blockquote", null, [p("one"), list("two", "three"), p("")]), page)).toBe(128);
  });

  it("stays finite in a column narrower than a table's cells", () => {
    expect(estimatedHeight(table(Array.from({ length: 30 }, () => "value")), page)).toBeLessThan(1000);
  });
});
