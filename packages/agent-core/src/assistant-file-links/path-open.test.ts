import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { inlinePathOpener, pathKind } from "@stoa/agent-core/open-inline-path";
import { expect, test, vi } from "vitest";

test("Host inspection uses the file kind regardless of its extension", async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "stoa-inline-paths-"));
  try {
    await mkdir(join(workspaceRoot, "reports", "q3.v2"), { recursive: true });
    await mkdir(join(workspaceRoot, "reports", "drafts"));
    await writeFile(join(workspaceRoot, "reports", "Makefile"), "build:\n");
    await writeFile(join(workspaceRoot, "reports", "release.md"), "# Release");
    const client = {
      listDirectory: (root: string, filePath: string) => readdir(resolve(root, filePath)),
    };
    const folders = new Set(["reports/q3.v2", "reports/drafts"]);
    for (const file of [
      ...folders,
      "reports/Makefile",
      "reports/release.md",
      "reports/missing.md",
    ]) {
      const opened = await pathKind({
        workspaceRoot,
        client,
        file,
        directory: "reports",
      });
      expect(opened).toEqual(
        folders.has(file) ? { kind: "directory", directoryPath: file } : { kind: "file" },
      );
    }
  } finally {
    await rm(workspaceRoot, { recursive: true });
  }
});

const scope = "/work/repo";
function openLinks(settings: Partial<Parameters<typeof inlinePathOpener>[0]> = {}) {
  const openFile = vi.fn();
  const openDirectory = vi.fn();
  const opener = inlinePathOpener({
    workspaceRoot: scope,
    client: null,
    openFile,
    openDirectory,
    ...settings,
  });
  return Object.assign(opener, { openFile, openDirectory });
}

test("an explicit location is routable even while the Host is unavailable", async () => {
  const links = openLinks();
  for (const path of [`${scope}/docs/`, "~/Downloads/reports/", "/mnt/docs/", "/", "~/", "C:/"]) {
    await links.open({ path, raw: path });
  }
  expect(links.openDirectory.mock.calls).toEqual([
    ["docs"],
    ["~/Downloads/reports"],
    ["/mnt/docs"],
    ["/"],
    ["~"],
    ["C:/"],
  ]);

  for (const file of ["Makefile", "/mnt/docs", "C:/project/notes"]) {
    await expect(
      pathKind({ file, directory: ".", workspaceRoot: scope, client: null }),
    ).resolves.toEqual({ kind: "file" });
  }
});

test("an outside folder without a trailing slash is inspected through its Host root", async () => {
  const listDirectory = vi.fn(async (_root: string, path: string) => {
    if (path === "~/projects/handoff" || path === "/mnt/docs") return { entries: [] };
    throw new Error("ENOTDIR");
  });
  const links = openLinks({
    client: {
      listDirectory,
      getDirectorySuggestions: async () => ({ entries: [], error: null }),
    },
  });
  await links.open({ path: "~/projects/handoff", raw: "~/projects/handoff" });
  await links.open({ path: "/mnt/docs", raw: "/mnt/docs" });
  await links.open({ path: "~/projects/handoff/plan.md", raw: "~/projects/handoff/plan.md" });

  expect(listDirectory.mock.calls).toEqual([
    ["~", "~/projects/handoff"],
    ["/", "/mnt/docs"],
    ["~", "~/projects/handoff/plan.md"],
  ]);
  expect(links.openDirectory.mock.calls).toEqual([["~/projects/handoff"], ["/mnt/docs"]]);
  expect(links.openFile.mock.calls).toEqual([[{ path: "~/projects/handoff/plan.md" }]]);
});

test.each(["replace", "leave"] as const)(
  "a pending directory lookup is canceled when we %s",
  async (change) => {
    let finish!: () => void;
    const pending = new Promise<void>((done) => {
      finish = done;
    });
    const links = openLinks({
      client: {
        listDirectory: () => pending,
        getDirectorySuggestions: async () => ({ entries: [], error: null }),
      },
    });
    const first = links.open({ raw: "report", path: `${scope}/report` });
    if (change === "leave") links.cancel();
    else await links.open({ raw: "notes.md:6", path: `${scope}/notes.md`, lineStart: 6 });
    finish();
    await first;
    expect(links.openDirectory).not.toHaveBeenCalled();
    if (change === "replace") {
      expect(links.openFile).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ path: "notes.md", lineStart: 6 }),
      );
    } else {
      expect(links.openFile).not.toHaveBeenCalled();
    }
  },
);

test("a later link wins while the Host resolves an earlier abbreviated filename", async () => {
  type Reply = Awaited<
    ReturnType<
      NonNullable<Parameters<typeof inlinePathOpener>[0]["client"]>["getDirectorySuggestions"]
    >
  >;
  let answer!: (value: Reply) => void;
  const pending = new Promise<Reply>((done) => {
    answer = done;
  });
  const lookup = vi.fn(() => pending);
  const links = openLinks({
    searchNested: true,
    client: {
      listDirectory: async () => {
        throw new Error("Not a folder");
      },
      getDirectorySuggestions: lookup,
    },
  });
  const first = links.open({
    raw: "specs/check.md:4",
    path: `${scope}/specs/check.md`,
    lineStart: 4,
  });
  await Promise.resolve();
  expect(lookup).toHaveBeenCalledWith(expect.objectContaining({ query: "specs/check.md" }));
  await links.open({ raw: "./report.md:8", path: `${scope}/report.md`, lineStart: 8 });
  answer({ entries: [{ path: "source/specs/check.md", kind: "file" }], error: null });
  await first;

  expect(links.openFile).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ path: "report.md", lineStart: 8 }),
  );
});

test("authored paths are never redirected to a deeper suffix match", async () => {
  const lookup = vi.fn(async () => ({
    entries: [{ kind: "file" as const, path: "nested/src/config.ts" }],
    error: null,
  }));
  const links = openLinks({
    searchNested: true,
    client: { listDirectory: vi.fn(), getDirectorySuggestions: lookup },
  });
  await links.open({ raw: "src/config.ts:5", path: `${scope}/src/config.ts`, lineStart: 5 }, true);
  expect(lookup).not.toHaveBeenCalled();
  expect(links.openFile).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ path: "src/config.ts", lineStart: 5 }),
  );
});
