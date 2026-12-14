import { expect, test } from "vitest";
import { diffLines } from "./git-diff";
test("diff line numbers follow both sides through additions, removals and later hunks", () => {
  const lines = diffLines(
    "--- a/file\n+++ b/file\n@@ -4,2 +4,3 @@\n old\n-removed\n+added\n+second\n@@ -50 +51 @@\n later",
  );
  expect(lines[1]?.kind).toBe("meta");
  expect(lines[3]).toMatchObject({ kind: "context", old: 4, next: 4, text: "old" });
  expect(lines[4]).toMatchObject({ kind: "remove", old: 5, next: null });
  expect(lines[5]).toMatchObject({ kind: "add", old: null, next: 5 });
  expect(lines[6]?.next).toBe(6);
  expect(lines[8]).toMatchObject({ old: 50, next: 51 });
});
