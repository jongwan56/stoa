import { absoluteEntryPath } from "@stoa/agent-core/local-file-path";
import { expect, test } from "vitest";

test.each([
  {
    case: "a POSIX workspace joins the entry with slashes",
    workspaceRoot: "/home/dev/app",
    entryPath: "src/ui/panel.ts",
    path: "/home/dev/app/src/ui/panel.ts",
  },
  {
    case: "the explorer's root entry is the workspace itself",
    workspaceRoot: "/home/dev/app",
    entryPath: ".",
    path: "/home/dev/app",
  },
  {
    case: "a workspace written with a trailing slash joins once",
    workspaceRoot: "/home/dev/app//",
    entryPath: "notes.txt",
    path: "/home/dev/app/notes.txt",
  },
  {
    case: "a Windows workspace joins the entry with backslashes",
    workspaceRoot: "D:\\dev\\app",
    entryPath: "src/ui/panel.ts",
    path: "D:\\dev\\app\\src\\ui\\panel.ts",
  },
  {
    case: "an entry already absolute stays as it is",
    workspaceRoot: "/home/dev/app",
    entryPath: "/var/log/build.log",
    path: "/var/log/build.log",
  },
  {
    case: "a home-rooted workspace joins entries under ~",
    workspaceRoot: "~/projects/handoff",
    entryPath: "1-plan.md",
    path: "~/projects/handoff/1-plan.md",
  },
  {
    case: "a POSIX filesystem root joins entries once",
    workspaceRoot: "/",
    entryPath: "tmp/build.log",
    path: "/tmp/build.log",
  },
  {
    case: "a home-rooted entry stays as it is",
    workspaceRoot: "/home/dev/app",
    entryPath: "~/notes.md",
    path: "~/notes.md",
  },
])("$case", ({ workspaceRoot, entryPath, path }) => {
  expect(absoluteEntryPath({ workspaceRoot, entryPath })).toBe(path);
});
