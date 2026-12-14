import { bestMatchIndex, inDrawnOrder } from "@stoa/agent-core/suggestion-navigation";
import { expect, test } from "vitest";

const ranked = ["best", "second", "third"];

test("suggestions above the Composer put the best match last, nearest the cursor, and start on it", () => {
  const shown = inDrawnOrder(ranked);
  expect(shown).toEqual(["third", "second", "best"]);
  expect(shown[bestMatchIndex(shown.length)]).toBe("best");
  // The ranking the caller gave is left as it was.
  expect(ranked).toEqual(["best", "second", "third"]);
});

test("an empty list starts on no suggestion", () => {
  expect(bestMatchIndex(0)).toBe(-1);
});
