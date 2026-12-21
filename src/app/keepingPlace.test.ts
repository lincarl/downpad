// @vitest-environment jsdom
import { Schema } from "@milkdown/kit/prose/model";
import { describe, expect, it } from "vitest";
import { WysiwygEditor } from "../editor/wysiwyg/WysiwygEditor";
import { DEFAULT_SETTINGS } from "../settings/defaults";
import { blankDoc, serializerStyleFromSettings } from "../state/types";
import { createAppStore } from "./createAppStore";
import { capturePlace, heldBlock, keepingPlace, PlacesBehindRecent, restorePlace, shownBlock } from "./keepingPlace";

/** An editor area with a document pane and a Markdown pane, scrolled. */
function area(): { editorArea: HTMLElement; wysiwyg: HTMLElement; raw: HTMLElement } {
  const editorArea = document.createElement("div");
  const wysiwyg = document.createElement("div");
  wysiwyg.className = "editor-pane editor-pane-wysiwyg";
  const raw = document.createElement("div");
  raw.className = "editor-pane editor-pane-raw";
  editorArea.append(wysiwyg, raw);
  editorArea.scrollTop = 10;
  wysiwyg.scrollTop = 200;
  raw.scrollTop = 300;
  return { editorArea, wysiwyg, raw };
}

/** As a reload does: the area starts again at the top, with new panes in
 *  place of the old ones. Returns the new panes. */
function rebuild(editorArea: HTMLElement): { wysiwyg: HTMLElement; raw: HTMLElement } {
  editorArea.scrollTop = 0;
  const panes = [...editorArea.querySelectorAll<HTMLElement>(".editor-pane")].map((old) => {
    const pane = document.createElement("div");
    pane.className = old.className;
    old.replaceWith(pane);
    return pane;
  });
  return { wysiwyg: panes[0], raw: panes[1] };
}

describe("a document's place", () => {
  it("is taken from the area and its panes, and put back onto the panes shown later", () => {
    const { editorArea } = area();
    const place = capturePlace(editorArea);
    expect([...place.tops]).toEqual([["area", 10], ["wysiwyg", 200], ["raw", 300]]);
    const built = rebuild(editorArea);
    restorePlace(editorArea, place);
    expect([editorArea.scrollTop, built.wysiwyg.scrollTop, built.raw.scrollTop]).toEqual([10, 200, 300]);
  });

  it("leaves a pane alone that the place has nothing for", () => {
    const { editorArea, raw } = area();
    raw.hidden = true;
    const place = capturePlace(editorArea);
    expect([...place.tops.keys()]).toEqual(["area", "wysiwyg"]);
    raw.hidden = false;
    raw.scrollTop = 40;
    restorePlace(editorArea, place);
    expect(raw.scrollTop).toBe(40);
  });

  it("leaves a pane alone that is hidden by the time the place is put back", () => {
    const { editorArea, wysiwyg, raw } = area();
    const place = capturePlace(editorArea);
    raw.hidden = true;
    raw.scrollTop = 40;
    wysiwyg.scrollTop = 0;
    restorePlace(editorArea, place);
    expect([wysiwyg.scrollTop, raw.scrollTop]).toEqual([200, 40]);
  });
});

describe("the block a reloaded document is held by", () => {
  const schema = new Schema({ nodes: {
    doc: { content: "block+" }, text: {}, paragraph: { group: "block", content: "text*" }, hr: { group: "block" },
    image: { group: "block", attrs: { src: {} } },
  } });
  /** A document of a paragraph for each text, a rule for each dash and an image
   *  for each name of a picture. */
  const doc = (blocks: Iterable<string>) => schema.node("doc", null, [...blocks].map((block) =>
    block === "-" ? schema.node("hr")
    : block.endsWith(".png") ? schema.node("image", { src: block })
    : schema.node("paragraph", null, [schema.text(block)])));
  /** Where `after` is held when the blocks of `before` at `indexes` show, the
   *  first of them from 50px above the top and each 100px tall. */
  const held = (before: Iterable<string>, after: Iterable<string>, ...indexes: number[]) =>
    heldBlock(indexes.map((index, nth) => shownBlock(doc(before), index, nth * 100 - 50)), doc(after));

  it("is the one at the top, wherever changes elsewhere moved it", () => {
    expect(held("abcdef", "abcdef", 2, 3)).toEqual({ index: 2, offset: -50 });
    expect(held("abcdef", "xyabcdez", 2, 3)).toEqual({ index: 4, offset: -50 });
    expect(held("abcdef", "bcdef", 2, 3)).toEqual({ index: 1, offset: -50 });
  });

  it("is the one at the top although blocks went in right below or above it", () => {
    expect(held("atbcd", "atxyzbcd", 1, 2, 3)).toEqual({ index: 1, offset: -50 });
    expect(held("atbcd", "axyztbcd", 1, 2, 3)).toEqual({ index: 4, offset: -50 });
    expect(held("atbcd", "axtybcd", 1, 2, 3)).toEqual({ index: 2, offset: -50 });
  });

  it("is the same one of blocks that look alike", () => {
    expect(held("a-b-c-d", "a-x-b-c-d", 3)).toEqual({ index: 5, offset: -50 });
    expect(held("atbtctd", "atxtbtctd", 3)).toEqual({ index: 5, offset: -50 });
  });

  it("is the next block on screen when the one at the top changed", () => {
    expect(held("abcdef", "axcdef", 1, 2, 3)).toEqual({ index: 2, offset: 50 });
  });

  describe("in a changelog that repeats its headings", () => {
    const version = (name: string) => [`## ${name}`, "### Added", `added ${name}`, "### Fixed", `fixed ${name}`];
    const changelog = ["5.0", "4.0", "3.0", "2.0", "1.0"].flatMap(version);
    /** The changelog with other blocks in place of `count` blocks from `at`. */
    const changed = (at: number, count: number, ...blocks: string[]) => [...changelog.slice(0, at), ...blocks, ...changelog.slice(at + count)];
    /** From the heading Fixed of 3.0 to the heading Added of 2.0. */
    const onScreen = [13, 14, 15, 16];

    it("is the paragraph below a renamed heading, not the same heading of another version", () => {
      expect(held(changelog, changed(13, 1, "### Bug fixes"), ...onScreen)).toEqual({ index: 14, offset: 50 });
    });

    it("is the version below a removed heading and paragraph", () => {
      expect(held(changelog, changed(13, 2), ...onScreen)).toEqual({ index: 13, offset: 150 });
    });

    it("is the version below a heading with changes on both sides, also when a version went in at the top", () => {
      const after = [...version("6.0"), ...changed(12, 3, "added more", "### Fixed", "fixed more")];
      expect(held(changelog, after, ...onScreen)).toEqual({ index: 20, offset: 150 });
    });
  });

  it("is an image at the top although the text on both sides of it changed", () => {
    expect(held(["a", "intro", "diagram.png", "b", "c"], ["a", "new intro", "diagram.png", "x", "y", "b", "c"], 2, 3, 4)).toEqual({ index: 2, offset: -50 });
    expect(held(["a", "intro", "diagram.png", "b"], ["a", "new intro", "other.png", "x", "b"], 2, 3)).toEqual({ index: 4, offset: 50 });
  });

  it("is the changed block when nothing else is on screen, also when blocks went in above it", () => {
    expect(held("abcdef", "abxdef", 2)).toEqual({ index: 2, offset: -50 });
    expect(held("abcdef", "yzabxdef", 2)).toEqual({ index: 4, offset: -50 });
  });

  it("is a block that is there when little of the document is left", () => {
    expect(held("abcdef", "x", 4)).toEqual({ index: 0, offset: -50 });
  });
});

describe("a place in the document view", () => {
  it("keeps the text of the blocks on screen and beside them, not of the whole document", { timeout: 60_000 }, async () => {
    const { editorArea, wysiwyg } = area();
    document.body.append(editorArea);
    editorArea.className = "editor-area";
    wysiwyg.replaceChildren();
    const editor = new WysiwygEditor();
    await editor.mount(wysiwyg, "far above\n\nabove\n\non screen\n\nbelow\n\nfar below\n", { onChange: () => {} }, serializerStyleFromSettings(DEFAULT_SETTINGS), {
      getSettings: () => DEFAULT_SETTINGS,
      getFilePath: () => null,
      requestSave: async () => false,
    });
    try {
      editorArea.getBoundingClientRect = () => new DOMRect(0, 0, 800, 500);
      [...wysiwyg.querySelectorAll("p")].forEach((block, index) => {
        block.getBoundingClientRect = () => new DOMRect(0, (index - 2) * 600, 800, 600);
      });
      const kept = JSON.stringify(capturePlace(editorArea));
      expect(kept).toContain("on screen");
      expect(kept).not.toContain("far ");
    } finally {
      await editor.destroy();
      editorArea.remove();
    }
  });
});

describe("the places of documents behind the Recent view", () => {
  /** A store with the tabs `a` and `b`, the second one in front, and an
   *  editor host that shows the editors of `shown`. */
  function tabs(shown: string | null) {
    const store = createAppStore();
    const first = store.get().activeTabId!;
    const second = store.addTab(blankDoc());
    const ids: Record<string, string> = { a: first, b: second };
    return { store, a: first, b: second, host: { shownTabId: shown === null ? null : ids[shown] } };
  }

  it("puts a document's place back when it shows again, once, also in editors built meanwhile", () => {
    const { editorArea } = area();
    const { store, host, b } = tabs("b");
    const places = new PlacesBehindRecent();
    places.take(editorArea, host, store);
    const built = rebuild(editorArea);
    places.giveBack(editorArea, b, () => b);
    expect([editorArea.scrollTop, built.wysiwyg.scrollTop, built.raw.scrollTop]).toEqual([10, 200, 300]);
    // The next time the document shows, it is where the user left it.
    built.wysiwyg.scrollTop = 50;
    places.giveBack(editorArea, b, () => b);
    expect(built.wysiwyg.scrollTop).toBe(50);
  });

  it("keeps a document's place while another tab shows, and gives that tab none", () => {
    const { editorArea } = area();
    const { store, host, a, b } = tabs("b");
    const places = new PlacesBehindRecent();
    places.take(editorArea, host, store);
    // The user leaves the Recent view for the other tab, whose panes are at the top.
    let built = rebuild(editorArea);
    places.giveBack(editorArea, a, () => a);
    expect([editorArea.scrollTop, built.wysiwyg.scrollTop, built.raw.scrollTop]).toEqual([0, 0, 0]);
    built = rebuild(editorArea);
    places.giveBack(editorArea, b, () => b);
    expect([editorArea.scrollTop, built.wysiwyg.scrollTop, built.raw.scrollTop]).toEqual([10, 200, 300]);
  });

  it("takes the place for the tab whose editors show, not for the store's tab in front, which is still being built", () => {
    const { editorArea } = area();
    // The store's tab in front is the second one already, and the panes are
    // still those of the first.
    const { store, host, a, b } = tabs("a");
    expect(store.get().activeTabId).toBe(b);
    const places = new PlacesBehindRecent();
    places.take(editorArea, host, store);
    let built = rebuild(editorArea);
    places.giveBack(editorArea, b, () => b);
    expect([built.wysiwyg.scrollTop, built.raw.scrollTop]).toEqual([0, 0]);
    built = rebuild(editorArea);
    places.giveBack(editorArea, a, () => a);
    expect([built.wysiwyg.scrollTop, built.raw.scrollTop]).toEqual([200, 300]);
  });

  it("forgets the place of a tab that was closed, and takes none when no editors show", () => {
    const { editorArea } = area();
    const { store, host, a, b } = tabs("b");
    const places = new PlacesBehindRecent();
    places.take(editorArea, host, store);
    store.closeTab(b);
    // The store's tab in front is the first one now, and no editors show.
    expect(store.get().activeTabId).toBe(a);
    places.take(editorArea, { shownTabId: null }, store);
    const built = rebuild(editorArea);
    places.giveBack(editorArea, b, () => b);
    places.giveBack(editorArea, null, () => null);
    places.giveBack(editorArea, a, () => a);
    expect([editorArea.scrollTop, built.wysiwyg.scrollTop, built.raw.scrollTop]).toEqual([0, 0, 0]);
  });
});

describe("keeping a reloaded document in place", () => {
  it("scrolls the new editors to where the old ones were", async () => {
    const { editorArea } = area();
    let built!: ReturnType<typeof rebuild>;
    await keepingPlace(editorArea, () => "tab", async () => { built = rebuild(editorArea); });
    expect([editorArea.scrollTop, built.wysiwyg.scrollTop, built.raw.scrollTop]).toEqual([10, 200, 300]);
  });

  it("scrolls nothing when another tab is in front once the reload ends", async () => {
    const { editorArea } = area();
    let inFront = "tab";
    let built!: ReturnType<typeof rebuild>;
    await keepingPlace(editorArea, () => inFront, async () => {
      // The user shows another tab during the reload, whose panes are at the top.
      inFront = "other";
      built = rebuild(editorArea);
    });
    expect([editorArea.scrollTop, built.wysiwyg.scrollTop, built.raw.scrollTop]).toEqual([0, 0, 0]);
  });
});
