import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const projectRoot = path.resolve(import.meta.dirname, "..");
const documentPane = ".editor-pane-wysiwyg:not([hidden])";
const textPane = ".editor-pane-raw:not([hidden])";
let directory: string;
let app: ElectronApplication | undefined;
let page: Page;

test.beforeEach(async () => {
  const temporaryRoot = path.join(projectRoot, "dev-temp", "electron-page-keys");
  await mkdir(temporaryRoot, { recursive: true });
  directory = await mkdtemp(path.join(temporaryRoot, "run-"));
  await mkdir(path.join(directory, "profile"));
  await writeFile(path.join(directory, "profile", "settings.toml"),
    "hasSeenWelcome = true\nhasCheckedDefaultHandler = true\nspellCheckEnabled = false\n");
});

test.afterEach(async ({}, testInfo) => {
  if (app) {
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({ response: 2, checkboxChecked: false });
    }).catch(() => {});
    await app.close();
  }
  app = undefined;
  if (testInfo.status === testInfo.expectedStatus) {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  }
});

/** Open `markdown` in the built desktop app, in a view, with a page size that
 *  does not depend on the screen. */
async function open(markdown: string, view: "Document" | "Split" | "Text" = "Document"): Promise<void> {
  const file = path.join(directory, "pages.md");
  await writeFile(file, markdown);
  const environment = Object.fromEntries(Object.entries(process.env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined && !["ELECTRON_RUN_AS_NODE", "DOWNPAD_DEV_URL"].includes(entry[0]),
  ));
  const executablePath = process.env.DOWNPAD_EXECUTABLE;
  app = await electron.launch({
    chromiumSandbox: true,
    executablePath,
    cwd: projectRoot,
    args: [...(executablePath ? [] : [path.join(projectRoot, "electron-dist", "main.js")]), file],
    env: { ...environment, DOWNPAD_USER_DATA_DIR: path.join(directory, "profile") },
  });
  page = await app.firstWindow();
  await expect(page.getByTestId("app-shell")).toHaveAttribute("data-started", "true");
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(1200, 760));
  await expect.poll(() => page.evaluate(() => innerHeight)).toBe(760);
  if (view !== "Document") await page.getByRole("radio", { name: view, exact: true }).click();
  await expect(page.locator(view === "Text" ? `${textPane} .cm-content` : `${documentPane} .ProseMirror`)).toContainText("Pages");
}

interface Shown {
  top: number;
  left: number;
  height: number;
  wide: boolean;
  /** Whether the caret, or the block that is selected, shows in the view. */
  caretShows: boolean;
}

/** Where `scroller` is scrolled and whether the caret shows in it, once the
 *  editors have drawn. */
function shown(scroller: string): Promise<Shown> {
  return page.evaluate(async (selector) => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const area = document.querySelector(selector)!;
    const box = area.getBoundingClientRect();
    const { anchorNode, anchorOffset, focusNode, focusOffset } = getSelection()!;
    const range = document.createRange();
    range.setStart(focusNode!, focusOffset);
    // The browser's selection starts before a selected block.
    const block = anchorNode!.childNodes[anchorOffset] ?? focusNode!.parentElement!;
    const cursor = document.activeElement!.closest(".cm-editor")?.querySelector(".cm-cursor-primary");
    const caret = cursor?.getBoundingClientRect() ?? range.getClientRects()[0] ?? (block as Element).getBoundingClientRect();
    return {
      top: area.scrollTop,
      left: area.scrollLeft,
      height: area.clientHeight,
      wide: area.scrollWidth > area.clientWidth,
      caretShows: caret.bottom > box.top && caret.top < box.top + area.clientHeight && caret.right >= box.left && caret.left <= box.left + area.clientWidth,
    };
  }, scroller);
}

/** Press Page Down or Page Up and check that it scrolls seven eighths of the
 *  view, so consecutive pages overlap by an eighth, keeps the horizontal
 *  position and leaves the caret in view. */
async function turnPage(key: "PageDown" | "PageUp", scroller: string): Promise<Shown> {
  const before = await shown(scroller);
  await page.keyboard.press(key);
  const after = await shown(scroller);
  const step = before.height * 0.875;
  expect(Math.abs(Math.abs(after.top - before.top) - step)).toBeLessThanOrEqual(2);
  expect(after.top > before.top).toBe(key === "PageDown");
  expect(after.left).toBe(before.left);
  expect(after.caretShows).toBe(true);
  return after;
}

const words = "alpha beta gamma delta epsilon zeta eta theta ".repeat(5).trim();
const paragraphs = (count: number): string[] => Array.from({ length: count }, (_, index) => `Paragraph ${index + 1} ${words}.`);
const rows = (count: number, cell: (row: number) => string): string =>
  ["| Code | Name | Notes |", "| --- | --- | --- |", ...Array.from({ length: count }, (_, index) => `| R-${index + 1} | Item ${index + 1} | ${cell(index)} |`)].join("\n");
const text = (...blocks: string[]): string => `${["# Pages", ...blocks].join("\n\n")}\n`;

const documents = {
  "a long plain document": text(...paragraphs(80)),
  "a tall table, with a row taller than the view": text(...paragraphs(1), rows(120, (row) => (row === 25 ? words.repeat(25) : "short")), ...paragraphs(20)),
  "a table wider than the page": text(...paragraphs(4), rows(120, (row) => `REF-${row}-${"X".repeat(160)}`), ...paragraphs(20)),
};

for (const [name, markdown] of Object.entries(documents)) {
  test(`Page Down and Page Up in the document view turn one page of ${name}`, async () => {
    await open(markdown);
    // From the middle of the view, where the browser's own Page Down skipped most.
    await page.mouse.click(600, 400);
    expect((await shown(".editor-area")).wide).toBe(name.includes("wider"));
    for (let press = 0; press < 5; press++) await turnPage("PageDown", ".editor-area");
    for (let press = 0; press < 5; press++) await turnPage("PageUp", ".editor-area");
  });
}

test("Page Down and Page Up stop with the caret at the end and the start of the document", async () => {
  await open(text(...paragraphs(20)));
  await page.locator(`${documentPane} .ProseMirror p`).nth(1).click();
  for (let press = 0; press < 5; press++) await page.keyboard.press("PageDown");
  await page.keyboard.type("END");
  await expect(page.locator(`${documentPane} .ProseMirror p`).last()).toHaveText(/theta\.END$/);
  for (let press = 0; press < 5; press++) await page.keyboard.press("PageUp");
  await page.keyboard.type("START");
  await expect(page.locator(`${documentPane} .ProseMirror h1`)).toHaveText("STARTPages");
  expect((await shown(".editor-area")).top).toBe(0);
});

test("Page Down turns the page from what the view shows after the caret was scrolled out of it", async () => {
  await open(documents["a long plain document"]);
  await page.locator(`${documentPane} .ProseMirror p`).first().click();
  await page.mouse.move(600, 400);
  await page.mouse.wheel(0, 2000);
  await expect.poll(async () => (await shown(".editor-area")).top).toBe(2000);
  await turnPage("PageDown", ".editor-area");
});

test("Page Down turns one page at a time through code and an image taller than the view", async () => {
  const code = Array.from({ length: 90 }, (_, index) => `const value${index} = ${index};`).join("\n");
  const image = `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="1600"><rect width="300" height="1600" fill="teal"/></svg>`;
  await writeFile(path.join(directory, "tall.svg"), image);
  await open(text(...paragraphs(3), `\`\`\`js\n${code}\n\`\`\``, ...paragraphs(3), "![](tall.svg)", ...paragraphs(20)));
  await expect.poll(() => page.locator(`${documentPane} .ProseMirror img`).evaluate((element) => element.getBoundingClientRect().height)).toBeGreaterThan(1000);
  await page.locator(`${documentPane} .ProseMirror p`).nth(1).click();
  await turnPage("PageDown", ".editor-area");
  // The key goes on from the code, and Shift selects in it.
  await expect(page.locator(`${documentPane} .cm-content`)).toBeFocused();
  await page.keyboard.press("Shift+PageDown");
  await expect.poll(() => page.evaluate(() => getSelection()!.toString().split("\n").length)).toBeGreaterThan(15);
  for (let press = 0; press < 5; press++) await turnPage("PageDown", ".editor-area");
  await expect(page.locator(`${documentPane} .ProseMirror`)).toBeFocused();
});

test("Shift with Page Down and Page Up moves the end of the selection and keeps its start", async () => {
  await open(text(...paragraphs(60)));
  const selected = (): Promise<string> => page.evaluate(() => getSelection()!.toString());
  await page.locator(`${documentPane} .ProseMirror p`).nth(1).click({ position: { x: 1, y: 8 } });
  await page.keyboard.press("Shift+PageDown");
  const one = await selected();
  await page.keyboard.press("Shift+PageDown");
  const two = await selected();
  expect(one).toMatch(/^Paragraph 2 /);
  expect(two.startsWith(one.trimEnd())).toBe(true);
  expect(two.length).toBeGreaterThan(one.length * 1.5);
  expect((await shown(".editor-area")).caretShows).toBe(true);
  await page.keyboard.press("Shift+PageUp");
  expect(await selected()).toBe(one);
});

test("Shift with Page Down selects whole cells from a table cell, and into a table from the text above it", async () => {
  await open(text(...paragraphs(1), rows(60, () => "short"), ...paragraphs(20)));
  await page.locator(`${documentPane} td`, { hasText: /^Item 2$/ }).click();
  await page.keyboard.press("Shift+PageDown");
  const cells = page.locator(`${documentPane} .selectedCell`);
  await expect(cells.first()).toHaveText("Item 2");
  const onePage = await cells.count();
  expect(onePage).toBeGreaterThan(5);
  await page.keyboard.press("Shift+PageDown");
  expect(await cells.count()).toBeGreaterThan(onePage);

  await page.locator(".editor-area").evaluate((area) => area.scrollTo(0, 0));
  await page.locator(`${documentPane} .ProseMirror > p`).first().click({ position: { x: 1, y: 8 } });
  await page.keyboard.press("Shift+PageDown");
  const selected = await page.evaluate(() => getSelection()!.toString());
  expect(selected).toMatch(/^Paragraph 1 /);
  expect(selected).toContain("Item 5");
});

test("Page Down and Page Up turn one page of the Text view and stop at its end", async () => {
  await open(documents["a table wider than the page"], "Text");
  await page.mouse.click(600, 400);
  for (let press = 0; press < 4; press++) await turnPage("PageDown", textPane);
  for (let press = 0; press < 4; press++) await turnPage("PageUp", textPane);
  await page.keyboard.press("Control+End");
  await page.keyboard.press("PageUp");
  for (let press = 0; press < 3; press++) await page.keyboard.press("PageDown");
  await page.keyboard.type("END");
  await expect(page.locator(`${textPane} .cm-line`).last()).toHaveText("END");
});

test("Shift with Page Down in the Text view selects from where the caret was", async () => {
  await open(text(rows(100, () => "short")), "Text");
  await page.locator(`${textPane} .cm-line`).nth(2).click({ position: { x: 7, y: 8 } });
  await page.keyboard.press("Shift+PageDown");
  await page.keyboard.press("Shift+PageDown");
  await page.keyboard.press("Delete");
  const line = page.locator(`${textPane} .cm-line`);
  await expect(line.first()).toHaveText("# Pages");
  await expect(line.nth(2)).toHaveText(/^\| R-[456]\d /);
});

for (const [name, pane, other, line] of [
  ["document", documentPane, textPane, ".ProseMirror p"],
  ["text", textPane, documentPane, ".cm-line"],
] as const) {
  test(`Page Down and Page Up turn one page of the Split view's ${name} pane, and the other pane follows`, async () => {
    await open(documents["a long plain document"], "Split");
    await page.locator(`${pane} ${line}`).nth(3).click();
    for (const key of ["PageDown", "PageDown", "PageDown", "PageUp", "PageUp"] as const) {
      const { top } = await turnPage(key, pane);
      await expect.poll(async () => Math.abs((await shown(other)).top - top)).toBeLessThanOrEqual(2);
    }
  });
}

test("Page Down shows the caret in a code block that is scrolled sideways", async () => {
  const code = Array.from({ length: 90 }, (_, index) => (index < 3 ? "x".repeat(300) : `short${index};`)).join("\n");
  await open(text(...paragraphs(3), `\`\`\`js\n${code}\n\`\`\``, ...paragraphs(20)));
  const scroller = page.locator(`${documentPane} .milkdown-code-block .cm-scroller`);
  const scrolled = (): Promise<number> => scroller.evaluate((element) => element.scrollLeft);
  const caretBesideLineNumbers = (): Promise<boolean> => scroller.evaluate((element) => {
    const caret = element.querySelector(".cm-cursor-primary")!.getBoundingClientRect();
    const numbers = element.querySelector(".cm-gutters")!.getBoundingClientRect();
    return caret.left >= numbers.right - 1 && caret.left <= element.getBoundingClientRect().right;
  });
  await page.locator(`${documentPane} .cm-line`).nth(1).click();
  await page.keyboard.press("End");
  await expect.poll(scrolled).toBeGreaterThan(1000);
  await turnPage("PageDown", ".editor-area");
  await expect.poll(caretBesideLineNumbers).toBe(true);

  // From the text above, ProseMirror hands the caret to the code block.
  await page.locator(".editor-area").evaluate((area) => area.scrollTo(0, 0));
  await scroller.evaluate((element) => element.scrollTo(1500, 0));
  await page.locator(`${documentPane} .ProseMirror > p`).nth(1).click();
  await turnPage("PageDown", ".editor-area");
  await expect(page.locator(`${documentPane} .cm-content`)).toBeFocused();
  await expect.poll(caretBesideLineNumbers).toBe(true);
});

test("Page Up to a document that starts with a formula whose code is hidden selects the formula", async () => {
  await open(`$$\na+b\n$$\n\n${text(...paragraphs(20))}`);
  const formula = page.locator(`${documentPane} .milkdown-code-block`);
  await formula.hover();
  await formula.locator(".preview-toggle-button").click();
  await expect(formula.locator(".cm-content")).toBeHidden();
  await page.locator(`${documentPane} .ProseMirror > p`).nth(1).click();
  await page.keyboard.press("PageUp");
  await page.keyboard.type("Z");
  // The key replaces the selected block, as after a click on its handle.
  await expect(formula).toHaveCount(0);
  await expect(page.locator(`${documentPane} .ProseMirror > p`).first()).toHaveText("Z");
  await expect(page.locator(`${documentPane} .ProseMirror`)).not.toContainText(/[^\n]Z/);
});

for (const view of ["Text", "Document"] as const) {
  const place = view === "Text" ? "the Text view" : "a code block";
  const pane = view === "Text" ? textPane : documentPane;
  const scroller = view === "Text" ? textPane : ".editor-area";
  const row = (index: number): string => `row ${String(index).padStart(3, "0")} abcdefghijklmnopqrstuvwxyz`;
  const openRows = (): Promise<void> =>
    open(`\`\`\`Pages\n${Array.from({ length: 200 }, (_, index) => row(index)).join("\n")}\n\`\`\`\n`, view);
  const scrollTo = (top: number): Promise<void> => page.locator(scroller).evaluate((element, to) => element.scrollTo(0, to), top);
  /** Click before the character at `column` of a row. */
  const clickRow = async (index: number, column: number, modifiers: "ControlOrMeta"[] = []): Promise<void> => {
    const line = page.locator(`${pane} .cm-line`, { hasText: row(index) });
    const x = await line.evaluate((element, at) => {
      const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode()!;
      const range = document.createRange();
      range.setStart(text, at);
      range.setEnd(text, at + 1);
      return range.getBoundingClientRect().left - element.getBoundingClientRect().left;
    }, column);
    await line.click({ position: { x: x + 1, y: 8 }, modifiers });
  };
  const saved = async (): Promise<string> => {
    await page.keyboard.press("ControlOrMeta+s");
    return readFile(path.join(directory, "pages.md"), "utf8");
  };
  /** Type a mark and return the row and column of each place it went in. */
  const marks = async (mark: string): Promise<{ row: number; column: number }[]> => {
    await page.keyboard.type(mark);
    await expect.poll(saved).toContain(mark);
    return (await saved()).split("\n").flatMap((line) => [...line.matchAll(new RegExp(mark, "g"))].map((found, before) => ({ row: Number(/row (\d+)/.exec(line.replaceAll(mark, ""))?.[1]), column: found.index - before })));
  };

  test(`Page Down and Page Up in ${place} keep the distance and the columns of several cursors`, async () => {
    await openRows();
    await clickRow(2, 12);
    await clickRow(3, 20, ["ControlOrMeta"]);
    // A page from here takes them past the lines CodeMirror still draws.
    await scrollTo(400);
    await clickRow(30, 16, ["ControlOrMeta"]);
    for (let press = 0; press < 3; press++) await turnPage("PageDown", scroller);
    await turnPage("PageUp", scroller);
    const [first, second, third] = await marks("X");
    expect(first!.row).toBeGreaterThan(60);
    expect(second).toEqual({ row: first!.row + 1, column: 20 });
    expect(third).toEqual({ row: first!.row + 28, column: 16 });
    expect(first!.column).toBe(12);
  });

  test(`Page Down in ${place} keeps cursors on one line apart that are far out of view`, async () => {
    await openRows();
    await clickRow(5, 10);
    await clickRow(5, 24, ["ControlOrMeta"]);
    await scrollTo(2200);
    await clickRow(120, 15, ["ControlOrMeta"]);
    await page.keyboard.press("PageDown");
    const [first, second, third] = await marks("X");
    expect(first!.row).toBeGreaterThan(20);
    expect(first!.column).toBe(10);
    expect(second).toEqual({ row: first!.row, column: 24 });
    expect(third).toEqual({ row: first!.row + 115, column: 15 });
  });

  test(`Shift with Page Up in ${place} extends every selection, also while the main cursor is at the start`, async () => {
    await openRows();
    await scrollTo(1800);
    await clickRow(100, 10);
    await scrollTo(0);
    await clickRow(0, 5, ["ControlOrMeta"]);
    await page.keyboard.press("Shift+PageUp");
    await page.keyboard.press("Shift+PageUp");
    await page.keyboard.press("Delete");
    await expect.poll(saved).not.toContain(row(99));
    const left = await saved();
    // The deleted text began in the column it ended in.
    expect(left).toMatch(/\nrow 0\d\d abcdefghijklmnopqrstuvwxyz\nrow 101 /);
    expect(left).toContain(row(20));
    expect(left).not.toContain(row(60));
  });
}

test("Shift with Page Down in the Text view extends every selection, also while the main cursor is at the end", async () => {
  await open(`Pages\n\n${Array.from({ length: 200 }, (_, index) => `row ${index}`).join("\n")}\n`, "Text");
  const line = page.locator(`${textPane} .cm-line`);
  await line.filter({ hasText: /^row 5$/ }).click({ position: { x: 1, y: 8 } });
  await page.locator(textPane).evaluate((element) => element.scrollTo(0, element.scrollHeight));
  await line.last().click({ modifiers: ["ControlOrMeta"], position: { x: 300, y: 8 } });
  await page.keyboard.press("Shift+PageDown");
  await page.keyboard.press("Delete");
  const saved = async (): Promise<string> => {
    await page.keyboard.press("ControlOrMeta+s");
    return readFile(path.join(directory, "pages.md"), "utf8");
  };
  await expect.poll(saved).not.toContain("row 5\n");
  const left = await saved();
  expect(left).toContain("row 4\n");
  expect(left).not.toContain("row 25\n");
  expect(left).toContain("row 50\n");
});
