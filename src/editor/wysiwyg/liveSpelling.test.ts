import { describe, expect, it } from "vitest";
import { Schema, type Node } from "@milkdown/kit/prose/model";
import { Transform } from "@milkdown/kit/prose/transform";
import { DecorationSet } from "@milkdown/kit/prose/view";
import type { SpellingWord } from "../spelling";
import { documentSpellingWords, keepSpellingMarks, paintSpellingMarks } from "./liveSpelling";

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "inline*" },
    code_block: { group: "block", content: "text*", code: true },
    text: { group: "inline" },
    hard_break: { inline: true, group: "inline" },
  },
  marks: { strong: {}, inlineCode: { code: true } },
});

describe("Document spelling model", () => {
  it("joins words across formatting and excludes inline and block code", () => {
    const doc = schema.nodes.doc.create(null, [
      schema.nodes.paragraph.create(null, [
        schema.text("sp"), schema.text("el", [schema.marks.strong.create()]), schema.text("ing "),
        schema.text("inlinecode", [schema.marks.inlineCode.create()]),
        schema.nodes.hard_break.create(), schema.text("blåbær"),
      ]),
      schema.nodes.code_block.create(null, schema.text("fencedcode")),
      schema.nodes.paragraph.create(null, schema.text("lastword")),
    ]);
    const words = documentSpellingWords(doc);
    expect(words.map(({ word }) => word)).toEqual(["speling", "blåbær", "lastword"]);
    for (const word of words) expect(doc.textBetween(word.from, word.to)).toBe(word.word);
  });
});

const paragraph = (text: string) => schema.nodes.paragraph.create(null, schema.text(text));
const document = (...texts: string[]) => schema.nodes.doc.create(null, texts.map(paragraph));

/** The words of `doc` that a checker without `misspelled` in its dictionary flags. */
const flagged = (doc: Node, ...misspelled: string[]): SpellingWord[] =>
  documentSpellingWords(doc).filter(({ word }) => misspelled.includes(word));

const markedText = (marks: DecorationSet, doc: Node): string[] =>
  marks.find().map(({ from, to }) => doc.textBetween(from, to));

describe("Document spelling marks across edits", () => {
  /** The words still marked after `edit` when `misspelled` were marked in `doc`. */
  function edited(doc: Node, misspelled: string[], edit: (transform: Transform) => void): string[] {
    const marks = paintSpellingMarks(DecorationSet.empty, doc, flagged(doc, ...misspelled));
    const transform = new Transform(doc);
    edit(transform);
    return markedText(keepSpellingMarks(marks, transform), transform.doc);
  }

  it("keeps marks on their words when text before, between or after them changes", () => {
    const doc = document("speling good recieve", "adress");
    const all = ["speling", "recieve", "adress"];
    expect(edited(doc, all, (tr) => tr.insert(13, schema.text(" new")))).toEqual(all);
    expect(edited(doc, all, (tr) => tr.insert(0, paragraph("New first line")))).toEqual(all);
    expect(edited(doc, all, (tr) => tr.split(9))).toEqual(all);
  });

  it("keeps the marks between two changes of one edit", () => {
    const doc = document("speling one", "recieve", "adress two");
    expect(edited(doc, ["speling", "recieve", "adress"], (tr) => tr.insert(31, schema.text("x")).insert(4, schema.text("l")))).toEqual(["recieve", "adress"]);
  });

  it("leaves the marks of the next block alone when a block's last word changes", () => {
    const doc = document("speling one", "recieve");
    const marks = paintSpellingMarks(DecorationSet.empty, doc, flagged(doc, "speling", "recieve"));
    const transform = new Transform(doc).insert(12, schema.text("x"));
    const next = doc.child(1);
    const kept = keepSpellingMarks(marks, transform);
    expect(markedText(kept, transform.doc)).toEqual(["speling", "recieve"]);
    // The same object, since rebuilding the marks of a large list or table on
    // each key is slow.
    expect(kept.forChild(14, next)).toBe(marks.forChild(13, next));
  });

  it("drops the mark of a word that the edit changed, and only that one", () => {
    const doc = document("speling good recieve", "adress");
    const all = ["speling", "recieve", "adress"];
    expect(edited(doc, all, (tr) => tr.insert(4, schema.text("l")))).toEqual(["recieve", "adress"]);
    expect(edited(doc, all, (tr) => tr.insert(8, schema.text("s")))).toEqual(["recieve", "adress"]);
    expect(edited(doc, all, (tr) => tr.delete(13, 14))).toEqual(["speling", "adress"]);
    expect(edited(doc, all, (tr) => tr.join(22))).toEqual(["speling"]);
    // The mark starts inside the unspaced text and ends with it.
    expect(edited(document("(speling adress"), ["speling", "adress"], (tr) => tr.insert(1, schema.text("x")))).toEqual(["adress"]);
  });

  it("drops a mark when text beside it makes it part of another word or a URL", () => {
    expect(edited(document("don' go adress"), ["don", "adress"], (tr) => tr.insert(5, schema.text("t")))).toEqual(["adress"]);
    expect(edited(document("http:/speling.com adress"), ["speling", "adress"], (tr) => tr.insert(7, schema.text("/")))).toEqual(["adress"]);
    // A zero-width no-break space does not end a word.
    expect(edited(document("don'\uFEFF go adress"), ["don", "adress"], (tr) => tr.insert(6, schema.text("t")))).toEqual(["adress"]);
  });

  it("drops marks from text that turns into code without a change to the text", () => {
    const doc = document("speling recieve", "adress");
    const misspelled = ["speling", "recieve", "adress"];
    expect(edited(doc, misspelled, (tr) => tr.addMark(1, 8, schema.marks.inlineCode.create()))).toEqual(["recieve", "adress"]);
    expect(edited(doc, misspelled, (tr) => tr.setBlockType(1, 1, schema.nodes.code_block))).toEqual(["adress"]);
  });
});

describe("painting Document spelling marks", () => {
  const doc = document("speling good", "recieve", "adress");

  it("returns the marks unchanged when the same words are misspelled", () => {
    const marks = paintSpellingMarks(DecorationSet.empty, doc, flagged(doc, "speling", "recieve"));
    expect(paintSpellingMarks(marks, doc, flagged(doc, "speling", "recieve"))).toBe(marks);
  });

  it("adds and removes marks so exactly the given words are marked", () => {
    const marks = paintSpellingMarks(DecorationSet.empty, doc, flagged(doc, "speling", "recieve"));
    expect(markedText(paintSpellingMarks(marks, doc, flagged(doc, "recieve", "adress")), doc)).toEqual(["recieve", "adress"]);
    expect(paintSpellingMarks(marks, doc, [])).toBe(DecorationSet.empty);
  });

  it("replaces a mark whose word now ends elsewhere", () => {
    const short = paintSpellingMarks(DecorationSet.empty, doc, [{ word: "spel", from: 1, to: 5 }]);
    expect(markedText(paintSpellingMarks(short, doc, flagged(doc, "speling")), doc)).toEqual(["speling"]);
  });
});
