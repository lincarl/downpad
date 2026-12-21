import { describe, expect, it } from "vitest";
import { pageStep } from "./pageKeys";

describe("pageStep", () => {
  it("scrolls seven eighths of the view", () => {
    expect(pageStep(800, false)).toBe(700);
    expect(pageStep(693, false)).toBe(606);
  });

  it("keeps 40px of a tall view on macOS, and an eighth of a short one", () => {
    expect(pageStep(800, true)).toBe(760);
    expect(pageStep(200, true)).toBe(175);
  });

  it("still moves in a view of no height", () => {
    expect(pageStep(0, false)).toBe(1);
  });
});
