import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

// The document view skips the layout of large blocks off screen
// (offscreenBlocks.ts). These tests check what that could break, and that it
// happens, without timing anything.

const root = path.resolve(import.meta.dirname, "..");
const documentView = ".editor-pane-wysiwyg:not([hidden]) .ProseMirror";
const tables = `${documentView} > .milkdown-table-block`;
const TABLES = 40;
/** Text whose lines the estimate counts too few of, as it takes these wide
 *  letters for letters of average width. */
const WIDE_TEXT = "WWWWWWWW ".repeat(20).trim();
let directory: string;
let file: string;
let app: ElectronApplication | undefined;
let page: Page;

test.beforeEach(async () => {
  await mkdir(path.join(root, "dev-temp", "electron-large"), { recursive: true });
  directory = await mkdtemp(path.join(root, "dev-temp", "electron-large", "run-"));
  await mkdir(path.join(directory, "profile"));
});

test.afterEach(async ({}, testInfo) => {
  if (app) {
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({ response: 2, checkboxChecked: false });
    }).catch(() => {});
    await app.close();
  }
  app = undefined;
  if (testInfo.status === testInfo.expectedStatus) await rm(directory, { recursive: true, force: true, maxRetries: 10 }).catch(() => {});
});

/** Tables of 12 rows, each under a heading, with `note` in their last cells. */
function manyTables(note = "short"): string[] {
  return Array.from({ length: TABLES }, (_, table) => [
    `## Table ${table + 1}`,
    ["| Code | Place | Note |", "| --- | --- | --- |", ...Array.from({ length: 12 }, (_, row) => `| T${table + 1}R${row + 1} | garden | ${note} |`)].join("\n"),
  ]).flat();
}

async function launch(...blocks: string[]): Promise<void> {
  await writeFile(path.join(directory, "profile", "settings.toml"), "hasSeenWelcome = true\nhasCheckedDefaultHandler = true\nspellCheckEnabled = false\n");
  file = path.join(directory, "large.md");
  await writeFile(file, blocks.join("\n\n") + "\n");
  const environment = Object.fromEntries(Object.entries(process.env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined && !["ELECTRON_RUN_AS_NODE", "DOWNPAD_DEV_URL"].includes(entry[0]),
  ));
  const executablePath = process.env.DOWNPAD_EXECUTABLE;
  app = await electron.launch({
    chromiumSandbox: true, executablePath, cwd: root,
    args: [...(executablePath ? [] : [path.join(root, "electron-dist", "main.js")]), file],
    env: { ...environment, DOWNPAD_USER_DATA_DIR: path.join(directory, "profile") },
  });
  page = await app.firstWindow();
  await expect(page.getByTestId("app-shell")).toHaveAttribute("data-started", "true");
  await expect(page.locator(tables)).toHaveCount(TABLES);
}

/** How many tables the browser has skipped. */
const skippedTables = (): Promise<number> =>
  page.locator(`${tables} table.children`).evaluateAll((all) => all.filter((table) => !table.checkVisibility({ contentVisibilityAuto: true })).length);

test("a document with many tables lays out only those near the screen, and all of them in the Split view", async () => {
  await launch("# Large", ...manyTables());
  await expect(page.locator(tables).first()).toBeInViewport();
  await expect.poll(skippedTables).toBeGreaterThan(TABLES / 2);
  await page.getByRole("radio", { name: "Split", exact: true }).click();
  await expect.poll(skippedTables).toBe(0);
  await page.getByRole("radio", { name: "Document", exact: true }).click();
  await expect.poll(skippedTables).toBeGreaterThan(TABLES / 2);
});

test("typing at the start, going to the end and finding a word far down work in a document whose tables are skipped", async () => {
  await launch("# Large", ...manyTables(WIDE_TEXT), "The last line has a zeppelin.");
  await page.locator(`${documentView} > h1`).click();
  await page.keyboard.press("Home");
  await page.keyboard.type("Very ");
  await page.keyboard.press("ControlOrMeta+s");
  await expect.poll(() => readFile(file, "utf8")).toMatch(/^# Very Large\n/);

  await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
  await expect(page.locator(`${documentView} > p`).last()).toBeInViewport({ ratio: 0.7 });
  await page.keyboard.type(" Really.");
  await page.keyboard.press("ControlOrMeta+s");
  await expect.poll(() => readFile(file, "utf8")).toMatch(/zeppelin\. Really\.\n$/);

  await page.keyboard.press("Control+h");
  const input = page.getByRole("textbox", { name: "Find in document" });
  const current = page.locator(".md-find-current");
  await input.fill("T20R7");
  await expect(page.locator(".find-count")).toHaveText("1 of 1");
  await expect(current).toHaveText("T20R7");
  await expect(current).toBeInViewport({ ratio: 1 });
});

test("the text on screen stays in place when a table above it turns out taller than estimated, with the caret on screen", async () => {
  await launch("# Large", ...manyTables(WIDE_TEXT));
  await expect.poll(skippedTables).toBeGreaterThan(TABLES / 2);
  const area = page.locator(".editor-area");
  await area.evaluate((element) => { element.scrollTop = element.scrollHeight * 0.6; });
  const height = await area.evaluate((element) => element.scrollHeight);
  const shifts: number[] = [];
  for (let step = 0; step < 12; step += 1) {
    const cell = await area.evaluateHandle((element) => {
      const { top } = element.getBoundingClientRect();
      return [...element.querySelectorAll("td:first-child p")].find((text) => text.getBoundingClientRect().top > top + 10)!;
    });
    await cell.asElement()!.click();
    await expect(page.locator(".prosemirror-virtual-cursor")).toBeInViewport();
    shifts.push(await cell.evaluate(async (text) => {
      const scroller = text.closest(".editor-area")!;
      const before = text.getBoundingClientRect().top;
      scroller.scrollBy(0, -400);
      for (let frame = 0; frame < 5; frame += 1) await new Promise(requestAnimationFrame);
      return Math.round(text.getBoundingClientRect().top - before - 400);
    }));
  }
  expect(await area.evaluate((element) => element.scrollHeight)).toBeGreaterThan(height);
  expect(shifts).toEqual(shifts.map(() => 0));
});

/** The first table cell of a row that starts on screen, and how far down. */
const topRow = () => page.locator(".editor-area").evaluate((area) => {
  const { top } = area.getBoundingClientRect();
  const cell = [...area.querySelectorAll(".editor-pane:not([hidden]) td:first-child p")]
    .find((text) => text.getBoundingClientRect().top >= top && text.checkVisibility({ contentVisibilityAuto: true }));
  return cell && { text: cell.textContent, down: Math.round(cell.getBoundingClientRect().top - top) };
});

/** Scroll down by `distance` in steps, as a wheel does, so that the tables on
 *  the way come near the screen one after another. */
async function scrollDown(distance: number): Promise<void> {
  await page.locator(".editor-area").evaluate(async (area, distance) => {
    for (let left = distance; left > 0; left -= 400) {
      area.scrollBy(0, Math.min(left, 400));
      for (let frame = 0; frame < 2; frame += 1) await new Promise(requestAnimationFrame);
    }
  }, distance);
}

test("a document shows the same rows after another tab was in front", async () => {
  await launch("# Large", ...manyTables(WIDE_TEXT));
  await expect.poll(skippedTables).toBeGreaterThan(TABLES / 2);
  await scrollDown(12_000);
  const before = await topRow();
  expect(before).toBeTruthy();
  // The other document is as tall, so the page stays scrolled as far in it.
  const other = path.join(directory, "other.md");
  await writeFile(other, `# Other\n\n${"A paragraph of the other document.\n\n".repeat(1500)}`);
  await app!.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  }, other);
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page.locator(`${documentView} > h1`)).toHaveText("Other");
  await page.getByRole("tab", { name: /large\.md/ }).click();
  await expect(page.locator(`${documentView} > h1`)).toHaveText("Large");
  await expect.poll(topRow).toEqual(before);
});

test("a document shows the same rows near the end of a tall table after the Recent view was in front", async () => {
  const rows = Array.from({ length: 60 }, (_, row) => `| Tall${row + 1} | garden | ${WIDE_TEXT} |`);
  await launch("# Large", ["| Code | Place | Note |", "| --- | --- | --- |", ...rows].join("\n"), ...manyTables(WIDE_TEXT).slice(0, -2));
  await expect.poll(skippedTables).toBeGreaterThan(TABLES / 2);
  const height = await page.locator(tables).first().evaluate((table) => table.getBoundingClientRect().height);
  await scrollDown(height - 1000);
  const before = await topRow();
  expect(before?.text).toMatch(/^Tall5/);
  await page.getByRole("button", { name: "Recent", exact: true }).click();
  await expect(page.locator(".recent-name").first()).toBeVisible();
  await page.getByRole("tab", { name: /large\.md/ }).click();
  await expect(page.locator(`${documentView} > h1`)).toBeAttached();
  await expect.poll(topRow).toEqual(before);
});

test("a table that was skipped shows its handles outside its box, and one wider than the page scrolls the page sideways", async () => {
  const wide = Array.from({ length: 14 }, (_, column) => `unbreakablevalue${column}`);
  await launch("# Large", ...manyTables().slice(0, -1), `| ${wide.join(" | ")} |\n|${" --- |".repeat(14)}\n| ${wide.join(" | ")} |`);
  await expect.poll(skippedTables).toBeGreaterThan(TABLES / 2);
  const table = page.locator(tables).nth(TABLES / 2);
  await table.scrollIntoViewIfNeeded();
  const header = table.locator("th").first();
  const handle = table.locator('[data-role="col-drag-handle"]');
  const middle = async () => {
    const box = (await header.boundingBox())!;
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  let shift = 0;
  await expect.poll(async () => {
    const { x, y } = await middle();
    shift = 1 - shift;
    await page.mouse.move(x + shift, y);
    return handle.getAttribute("data-show");
  }).toBe("true");
  // The handle straddles the table's top edge. Its upper half takes a click
  // only when the table does not clip it.
  await expect.poll(() => handle.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(box.left + box.width / 2, box.top + 3));
  })).toBe(true);

  await page.locator(tables).last().scrollIntoViewIfNeeded();
  await expect.poll(() => page.locator(".editor-area").evaluate((area) => {
    area.scrollLeft = 200;
    return area.scrollLeft;
  })).toBe(200);
});

test("the printed document holds the tables that never came near the screen", async () => {
  await launch("# Large", ...manyTables());
  await expect.poll(skippedTables).toBeGreaterThan(TABLES / 2);
  await page.getByRole("button", { name: "Print", exact: true }).click();
  await expect(page.locator(".print-workspace .print-page").first()).toBeVisible();
  const cells = page.locator(".print-workspace .print-page-body td:first-child");
  const codes = Array.from({ length: TABLES }, (_, table) => Array.from({ length: 12 }, (_, row) => `T${table + 1}R${row + 1}`)).flat();
  expect((await cells.allInnerTexts()).map((code) => code.trim())).toEqual(codes);
});
