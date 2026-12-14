import { expect, test } from "vitest";
import { MAX_RETAINED_TABS, retainRecentTab } from "./retained-tabs";

test("retains only the most recent existing tabs", () => {
  let retained: string[] = [];
  const existing = new Set(Array.from({ length: 10 }, (_, index) => `tab-${index}`));
  for (const id of existing) retained = retainRecentTab(retained, id, existing);
  expect(retained).toHaveLength(MAX_RETAINED_TABS);
  expect(retained).toEqual(["tab-9", "tab-8"]);
  existing.delete("tab-8");
  expect(retainRecentTab(retained, "tab-3", existing)).not.toContain("tab-8");
});
