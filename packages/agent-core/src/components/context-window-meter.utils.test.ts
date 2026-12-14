import { contextUsedPercent, shortTokenCount } from "@stoa/agent-core/token-display";
import { expect, test } from "vitest";

test("a provider can report more tokens than its nominal window", () => {
  expect(contextUsedPercent(240, 200)).toBe(120);
});

test("no share is given without a count and a window", () => {
  expect(contextUsedPercent(null, 200)).toBeNull();
  expect(contextUsedPercent(10, 0)).toBeNull();
  expect(contextUsedPercent(-1, 200)).toBeNull();
});

test("token counts shorten to thousands and millions", () => {
  expect([999, 1_234, 1_500_000].map(shortTokenCount)).toEqual(["999", "1k", "2m"]);
});
