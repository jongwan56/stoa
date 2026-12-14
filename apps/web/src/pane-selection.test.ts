import { expect, test } from "vitest";
import { reconcilePaneSelection } from "./pane-selection";

test("removed selection chooses the next surviving neighbor, then the previous one", () => {
  const previous = { paneId: "b", order: ["a", "b", "c", "d"] };
  expect(reconcilePaneSelection(previous, ["d", "a"]).paneId).toBe("d");
  expect(reconcilePaneSelection(previous, ["a"]).paneId).toBe("a");
});

test("selection follows identity through reorder and ignores inserted panes", () => {
  expect(reconcilePaneSelection({ paneId: "b", order: ["a", "b"] }, ["c", "b", "a"]).paneId).toBe(
    "b",
  );
});

test("cold and completely replaced layouts select their first pane without reviving stale identity", () => {
  expect(reconcilePaneSelection(undefined, ["a", "b"]).paneId).toBe("a");
  expect(reconcilePaneSelection({ paneId: "old", order: ["old"] }, ["new"]).paneId).toBe("new");
  expect(reconcilePaneSelection(undefined, []).paneId).toBeNull();
});
