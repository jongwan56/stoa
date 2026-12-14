import { expect, test } from "vitest";
import { extractToolCallFilePath } from "./extract-tool-call-file-path";

test.each(["read", "edit", "write"] as const)(
  "typed %s details retain their file target",
  (type) => {
    expect(extractToolCallFilePath({ type, filePath: "/work/src/entry.ts" })).toBe(
      "/work/src/entry.ts",
    );
  },
);

test.each([
  ["cat ~/worklog.md", "~/worklog.md"],
  ["wc -l ~/notes/draft.md", "~/notes/draft.md"],
  ["head -n 5 src/main.rs", "src/main.rs"],
  ["tail -f /var/log/build.log", "/var/log/build.log"],
  ["less ./guide.md", "./guide.md"],
  ["stat /tmp/build.out", "/tmp/build.out"],
])("the read-only shell record %s exposes its one file as a Pane target", (command, path) => {
  expect(extractToolCallFilePath({ type: "shell", command })).toBe(path);
});

test.each([
  "cat notes.md | grep title",
  "cat input.md > stale.md",
  "cat one.md two.md",
  "echo no-file",
  "ls /tmp",
  "mv draft.md saved.md",
])("compound and unrelated commands get no open-file action (%s)", (command) => {
  expect(extractToolCallFilePath({ type: "shell", command })).toBeNull();
});

test("missing and non-file detail types do not create a file target", () => {
  const detail = [
    { type: "read", filePath: "" },
    { type: "search", query: "todo" },
    { type: "unknown", input: null, output: null },
    undefined,
  ] as const;
  expect(detail.map(extractToolCallFilePath)).toEqual(detail.map(() => null));
});
