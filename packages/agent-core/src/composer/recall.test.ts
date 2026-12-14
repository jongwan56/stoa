import { ComposerRecall } from "@stoa/agent-core/composer/recall";
import { expect, test, vi } from "vitest";

const previous = ["Review the release", "Summarize the patch"];

function field(messages: readonly string[] = previous) {
  const recall = new ComposerRecall();
  let text = "";
  let entered = null as string | null;
  const prevent = vi.fn();
  return {
    type(value: string) {
      text = value;
    },
    get recalling() {
      return recall.isShowing(text);
    },
    get text() {
      return text;
    },
    press(key: string, start = text.length, end = start, hasModifier = false) {
      entered = recall.handleKeyPress(
        {
          key,
          hasModifier,
          input: { text, selection: { start, end } },
          preventDefault: prevent,
        },
        () => messages,
      );
      if (entered !== null) text = entered;
      return entered;
    },
  };
}

test("ArrowUp and ArrowDown walk only the saved prompts and return to a blank field", () => {
  const view = field();
  const moves = ["ArrowDown", "ArrowUp", "ArrowUp", "ArrowUp", "ArrowDown", "ArrowDown"];
  expect(moves.map((key) => view.press(key))).toEqual([
    null,
    previous[0],
    previous[1],
    null,
    previous[0],
    "",
  ]);
  expect(view.recalling).toBe(false);
  expect(field([]).press("ArrowUp")).toBeNull();
});

test("content already in the editor and edits to a recalled prompt stay owned by the caret", () => {
  const view = field();
  view.type("New draft");
  expect(view.press("ArrowUp")).toBeNull();
  expect(view.press("ArrowDown")).toBeNull();
  view.type("");
  view.press("ArrowUp");
  view.type("Review just the published release");
  expect(view.recalling).toBe(false);
  expect(view.press("ArrowUp")).toBeNull();
  expect(view.press("ArrowDown")).toBeNull();
});

test("a multiline prompt uses the caret until it reaches the edge in its direction", () => {
  const latest = "First requirement\nSecond requirement";
  const view = field([latest, "Previous task"]);
  expect(view.press("ArrowUp")).toBe(latest);
  expect(view.press("ArrowUp", latest.length)).toBeNull();
  expect(view.press("ArrowUp", 1)).toBe("Previous task");
  expect(view.press("ArrowDown")).toBe(latest);
  expect(view.press("ArrowDown", 1)).toBeNull();
  expect(view.press("ArrowDown")).toBe("");
});

test("modified arrows, unrelated keys and a selected range are left to the browser", () => {
  const view = field();
  expect(view.press("ArrowUp", 0, 0, true)).toBeNull();
  expect(view.press("Enter")).toBeNull();
  view.press("ArrowUp");
  expect(view.press("ArrowUp", 0, 6)).toBeNull();
});
