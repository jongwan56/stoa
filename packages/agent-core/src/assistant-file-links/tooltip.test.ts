import { linkTooltipPath } from "@stoa/agent-core/document-links";
import { expect, it } from "vitest";

it.each([
  {
    target: { path: "D:/Work/Repo/lib/main.rs", lineStart: 2, lineEnd: 6 },
    workspaceRoot: "D:\\Work\\Repo",
    label: "lib/main.rs:2-6",
  },
  {
    target: { path: "D:/lib/main.rs", lineStart: 3 },
    workspaceRoot: "D:\\",
    label: "lib/main.rs:3",
  },
  { target: { path: "/home/work/repo" }, workspaceRoot: "/home/work/repo", label: "." },
  {
    target: { path: "D:/Work/Repo/", lineStart: 4 },
    workspaceRoot: "d:\\work\\repo",
    label: ".:4",
  },
  {
    target: { path: "/home/work/notes.txt" },
    workspaceRoot: "/home/work/repo",
    label: "/home/work/notes.txt",
  },
  {
    target: { path: "D:/Work/notes.txt", lineStart: 6 },
    workspaceRoot: "D:\\Work\\Repo",
    label: "D:/Work/notes.txt:6",
  },
  {
    target: { path: "lib/main.rs", lineStart: 11 },
    workspaceRoot: undefined,
    label: "lib/main.rs:11",
  },
])("names the file on the tooltip as $label", ({ label, target, workspaceRoot }) => {
  expect(linkTooltipPath(target, workspaceRoot)).toBe(label);
});
