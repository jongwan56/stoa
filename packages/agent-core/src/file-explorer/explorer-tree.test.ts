import {
  isHiddenPath,
  orderEntries,
  REOPEN_DEPTH,
  relistOpenFolders,
  reopenFolders,
  settleOpenFolders,
  shownEntries,
  treeRows,
  withFolder,
} from "@stoa/agent-core/explorer-tree";
import {
  type ExplorerDirectory,
  type ExplorerEntry,
  SUPERSEDED,
} from "@stoa/agent-core/file-explorer";
import { describe, expect, test, vi } from "vitest";

function file(path: string, size = 0, modifiedAt = "2026-11-01T00:00:00Z"): ExplorerEntry {
  return { path, name: path.split("/").pop() ?? path, kind: "file", size, modifiedAt };
}
function folder(path: string, modifiedAt = "2026-11-01T00:00:00Z"): ExplorerEntry {
  return { ...file(path, 0, modifiedAt), kind: "directory" };
}
const listing = (path: string, entries: ExplorerEntry[]): ExplorerDirectory => ({ path, entries });
const names = (rows: { entry: ExplorerEntry; depth: number }[]) =>
  rows.map(({ entry, depth }) => `${"  ".repeat(depth)}${entry.name}`);

describe("hidden entries", () => {
  test("an entry is hidden by a leading dot in its name or in any folder above it", () => {
    expect(isHiddenPath(".env")).toBe(true);
    expect(isHiddenPath("app/.cache/data.json")).toBe(true);
    expect(isHiddenPath("app/src/main.ts")).toBe(false);
    expect(isHiddenPath(".")).toBe(false);
    expect(isHiddenPath("../notes")).toBe(false);
  });

  test("hidden entries leave the list only while hidden files are hidden", () => {
    const entries = [file(".env"), folder(".github"), folder("src"), file("README.md")];
    expect(shownEntries(entries, true)).toEqual(entries);
    expect(shownEntries(entries, false).map((entry) => entry.name)).toEqual(["src", "README.md"]);
  });
});

describe("ordering", () => {
  const entries = [
    file("b.md", 10, "2026-11-03T00:00:00Z"),
    folder("zeta", "2026-11-01T00:00:00Z"),
    file("a.md", 30, "2026-11-01T00:00:00Z"),
    folder("alpha", "2026-11-05T00:00:00Z"),
    file("c.md", 20, "2026-11-02T00:00:00Z"),
  ];
  const order = (sort: "name" | "modified" | "size") =>
    orderEntries(entries, sort).map((entry) => entry.name);

  test("folders come first, then each kind by name", () => {
    expect(order("name")).toEqual(["alpha", "zeta", "a.md", "b.md", "c.md"]);
  });

  test("by modified time the newest comes first, folders still first", () => {
    expect(order("modified")).toEqual(["alpha", "zeta", "b.md", "c.md", "a.md"]);
  });

  test("by size the largest comes first, and equal sizes keep the Host's order", () => {
    expect(order("size")).toEqual(["zeta", "alpha", "a.md", "c.md", "b.md"]);
  });
});

describe("the tree's rows", () => {
  const folders = new Map([
    [".", listing(".", [file("README.md"), folder("src"), folder("docs"), file(".env")])],
    ["src", listing("src", [file("src/main.ts"), folder("src/lib")])],
    ["src/lib", listing("src/lib", [file("src/lib/util.ts")])],
    ["docs", listing("docs", [file("docs/guide.md")])],
  ]);

  test("show each open, listed folder's entries under it, indented by depth", () => {
    const rows = treeRows({
      folders,
      open: new Set([".", "src", "src/lib"]),
      sort: "name",
      showHidden: false,
    });
    expect(names(rows)).toEqual(["docs", "src", "  lib", "    util.ts", "  main.ts", "README.md"]);
  });

  test("leave out a closed folder's entries, and an open folder not listed yet shows bare", () => {
    const rows = treeRows({
      folders: new Map([...folders].filter(([path]) => path !== "docs")),
      open: new Set([".", "docs"]),
      sort: "name",
      showHidden: true,
    });
    expect(names(rows)).toEqual(["docs", "src", ".env", "README.md"]);
  });

  test("are none before the workspace is listed", () => {
    expect(
      treeRows({ folders: new Map(), open: new Set(["."]), sort: "name", showHidden: true }),
    ).toEqual([]);
  });

  test("enter a folder once even when listings loop back to it", () => {
    const looping = new Map([
      [".", listing(".", [folder("a")])],
      ["a", listing("a", [folder("a")])],
    ]);
    const rows = treeRows({
      folders: looping,
      open: new Set(["a"]),
      sort: "name",
      showHidden: true,
    });
    expect(names(rows)).toEqual(["a", "  a"]);
  });

  test("reach ten thousand levels deep without running out of stack", () => {
    const depth = 10_000;
    const deep = new Map<string, ExplorerDirectory>();
    let path = ".";
    for (let level = 0; level < depth; level += 1) {
      const child = path === "." ? "d" : `${path}/d`;
      deep.set(path, listing(path, [folder(child)]));
      path = child;
    }
    const rows = treeRows({
      folders: deep,
      open: new Set(deep.keys()),
      sort: "name",
      showHidden: true,
    });
    expect(rows).toHaveLength(depth);
    expect(rows.at(-1)?.depth).toBe(depth - 1);
  });

  test("hold a folder of 150,000 files", () => {
    const many = Array.from({ length: 150_000 }, (_, index) =>
      file(`big/${String(index).padStart(6, "0")}.log`),
    );
    const rows = treeRows({
      folders: new Map([
        [".", listing(".", [folder("big")])],
        ["big", listing("big", many)],
      ]),
      open: new Set(["big"]),
      sort: "name",
      showHidden: true,
    });
    expect(rows).toHaveLength(many.length + 1);
    expect(rows.at(-1)).toEqual({ entry: many.at(-1), depth: 1 });
  });
});

describe("reopening saved folders", () => {
  /** A Host whose workspace nests `levels` folders, each listing only the next. */
  function nested(levels: number) {
    const paths = Array.from({ length: levels }, (_, index) =>
      Array.from({ length: index + 1 }, (_, level) => `l${level}`).join("/"),
    );
    const listings = new Map(
      [".", ...paths].map((path, index) => {
        const next = paths[index];
        return [path, listing(path, next ? [folder(next)] : [])] as const;
      }),
    );
    return { paths, listings };
  }

  test(`lists saved open folders level by level, down to ${REOPEN_DEPTH} levels`, async () => {
    const { paths, listings } = nested(REOPEN_DEPTH + 2);
    const list = vi.fn(async (path: string) => listings.get(path) ?? null);
    const reopened = await reopenFolders({
      workspace: listings.get(".") as ExplorerDirectory,
      open: new Set(paths),
      showHidden: true,
      list,
    });
    expect(reopened).toEqual([".", ...paths.slice(0, REOPEN_DEPTH)]);
    expect(list.mock.calls.map(([path]) => path)).toEqual(paths.slice(0, REOPEN_DEPTH));
  });

  test("leaves a folder alone whose parent is closed, hidden or gone", async () => {
    const list = vi.fn(async (path: string) =>
      path === "gone" ? null : listing(path, [folder(`${path}/inner`)]),
    );
    const reopened = await reopenFolders({
      workspace: listing(".", [folder("closed"), folder(".hidden"), folder("gone")]),
      open: new Set(["closed/inner", ".hidden", "gone", "gone/inner"]),
      showHidden: false,
      list,
    });
    expect(reopened).toEqual(["."]);
    expect(list.mock.calls.map(([path]) => path)).toEqual(["gone"]);
  });

  test("stops once a newer listing overtook one of its own", async () => {
    const reopened = await reopenFolders({
      workspace: listing(".", [folder("src")]),
      open: new Set(["src"]),
      showHidden: true,
      list: async () => SUPERSEDED,
    });
    expect(reopened).toBe(SUPERSEDED);
  });

  test("keeps what the user opened or closed while it ran", () => {
    const saved = new Set([".", "src", "src/lib", "docs"]);
    // Meanwhile the user closed `src/lib` and opened `tests`.
    const now = new Set([".", "src", "docs", "tests"]);
    // `docs` no longer lists.
    expect(settleOpenFolders(saved, now, [".", "src", "src/lib"])).toEqual([".", "src", "tests"]);
  });
});

test("a folder opens and closes in the saved list", () => {
  const opened = withFolder([".", "src"], "docs", true);
  expect(opened).toEqual([".", "src", "docs"]);
  expect(withFolder(opened, "docs", true)).toEqual(opened);
  expect(withFolder(opened, "src", false)).toEqual([".", "docs"]);
});

describe("refreshing", () => {
  test("lists the workspace and its open folders again and drops every other listing", async () => {
    const reset = vi.fn();
    const list = vi.fn(async (_path: string) => null);
    await relistOpenFolders({ open: new Set(["src", ".cache"]), showHidden: false, list, reset });
    expect(reset).toHaveBeenCalledWith([".", "src"]);
    expect(list.mock.calls.map(([path]) => path)).toEqual([".", "src"]);
  });

  test("relists hidden open folders while hidden files show", async () => {
    const list = vi.fn(async (_path: string) => null);
    await relistOpenFolders({
      open: new Set([".", ".cache"]),
      showHidden: true,
      list,
      reset: () => {},
    });
    expect(list.mock.calls.map(([path]) => path)).toEqual([".", ".cache"]);
  });
});
