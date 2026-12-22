import { expect, it } from "vitest";
import { betweenBlocks, heightAt } from "./viewPlace";
import type { Anchor } from "./splitAlign";

const blocks: Anchor[] = [0, 1, 2, 3].map((n) => ({ doc: n, source: 10 + n, text: true, spaceable: true }));

it("keeps the part of a wrapped paragraph on screen even when a neighbouring block cannot be measured", () => {
  const place = betweenBlocks(160, blocks, (block) => block ? [20, 100, NaN, 340][block.doc] : 400);
  expect(heightAt(place, (block) => block ? [10, 70, 120, 190][block.source - 10] : 220)).toBe(100);
});

it("keeps a place inside the last block and treats the very top separately from the first line", () => {
  const before = (block: Anchor | undefined) => block ? 20 + 100 * block.doc : 1320;
  const after = (block: Anchor | undefined) => block ? 50 + 50 * block.doc : 700;
  expect(heightAt(betweenBlocks(820, blocks, before), after)).toBe(450);
  expect(heightAt(betweenBlocks(0, blocks, before), after)).toBe(0);
});
