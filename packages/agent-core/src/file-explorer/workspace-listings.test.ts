import type { StoaDaemonClient } from "@stoa/agent-core/client";
import {
  buildWorkspaceExplorerStateKey,
  type ExplorerDirectory,
  SUPERSEDED,
  workspaceListings,
} from "@stoa/agent-core/file-explorer";
import { signal } from "@stoa/view/reactive";
import { describe, expect, test, vi } from "vitest";

const folder = (path: string, ...names: string[]): ExplorerDirectory => ({
  path,
  entries: names.map((name) => ({
    name,
    path: path === "." ? name : `${path}/${name}`,
    kind: "file",
    size: 0,
    modifiedAt: "",
  })),
});

/** A Host whose listings wait until the test answers them, in the order they were asked. */
function heldHost() {
  const asked: {
    path: string;
    answer(folder: ExplorerDirectory): void;
    fail(error: Error): void;
  }[] = [];
  const client = {
    listDirectory: (_cwd: string, path: string) =>
      new Promise<ExplorerDirectory>((resolve, reject) => {
        asked.push({ path, answer: resolve, fail: reject });
      }),
  } as unknown as StoaDaemonClient;
  return { asked, client: signal<StoaDaemonClient | null>(client) };
}

describe("listing a folder", () => {
  test("shows it as pending until the Host answers, then keeps the folder", async () => {
    const host = heldHost();
    const listings = workspaceListings({ client: host.client, cwd: "/work" });
    const listed = listings.list("src");
    expect([...listings.pending()]).toEqual(["src"]);
    const src = folder("src", "main.ts");
    host.asked[0]?.answer(src);
    await expect(listed).resolves.toBe(src);
    expect(listings.pending().size).toBe(0);
    expect(listings.folders().get("src")).toBe(src);
  });

  test("an empty path lists the workspace", async () => {
    const listDirectory = vi.fn(async () => folder("."));
    const client = signal({ listDirectory } as unknown as StoaDaemonClient);
    await workspaceListings({ client, cwd: "/work" }).list("");
    expect(listDirectory).toHaveBeenCalledWith("/work", ".");
  });

  test("a failure says what the Host said until the next listing starts", async () => {
    const host = heldHost();
    const listings = workspaceListings({ client: host.client, cwd: "/work" });
    const failing = listings.list("docs");
    host.asked[0]?.fail(new Error("EACCES: permission denied"));
    await expect(failing).resolves.toBeNull();
    expect(listings.failure()).toEqual({ path: "docs", message: "EACCES: permission denied" });
    void listings.list(".");
    expect(listings.failure()).toBeNull();
  });

  test("without a connection it fails, saying the Host is not connected", async () => {
    const listings = workspaceListings({ client: signal(null), cwd: "/work" });
    await expect(listings.list(".")).resolves.toBeNull();
    expect(listings.failure()?.path).toBe(".");
  });

  test.each(["answers", "fails"] as const)(
    "a listing overtaken by a newer one of the same folder is dropped when it %s",
    async (outcome) => {
      const host = heldHost();
      const listings = workspaceListings({ client: host.client, cwd: "/work" });
      const older = listings.list("src");
      const newer = listings.list("src");
      const [first, second] = host.asked;
      const current = folder("src", "new.ts");
      second?.answer(current);
      await newer;
      if (outcome === "answers") first?.answer(folder("src", "old.ts"));
      else first?.fail(new Error("Offline"));
      await expect(older).resolves.toBe(SUPERSEDED);
      expect(listings.folders().get("src")).toBe(current);
      expect(listings.failure()).toBeNull();
    },
  );
});

describe("a reset", () => {
  test("keeps only the folders it names and drops every listing under way", async () => {
    const host = heldHost();
    const listings = workspaceListings({ client: host.client, cwd: "/work" }, [
      [".", folder(".", "docs", "assets")],
      ["docs", folder("docs", "guide.md")],
      ["assets", folder("assets", "logo.png")],
    ]);
    listings.select("docs/guide.md");
    const abandoned = listings.list("assets");
    listings.reset([".", "docs"]);
    expect([...listings.folders().keys()]).toEqual([".", "docs"]);
    expect(listings.pending().size).toBe(0);
    expect(listings.selected()).toBe("docs/guide.md");
    host.asked[0]?.answer(folder("assets", "stale.png"));
    await expect(abandoned).resolves.toBe(SUPERSEDED);
    expect(listings.folders().has("assets")).toBe(false);
  });
});

describe("changing entries", () => {
  function changingHost(success: boolean) {
    const listDirectory = vi.fn(async (_cwd: string, path: string) => folder(path));
    const reply = { success, error: success ? null : "exists" };
    const client = {
      listDirectory,
      createFileEntry: vi.fn(async () => ({ ...reply, path: "docs/new.md" })),
      renameFileEntry: vi.fn(async () => ({ ...reply, renamedPath: "docs/b.md" })),
      duplicateFileEntry: vi.fn(async () => ({ ...reply, duplicatedPath: "docs/a copy.md" })),
      deleteFileEntry: vi.fn(async () => reply),
    };
    return { client, listings: workspaceListings({ client: signal(client as never), cwd: "/w" }) };
  }

  test("asks the Host in the workspace and lists the changed folder again", async () => {
    const { client, listings } = changingHost(true);
    await listings.create({ parentPath: "docs", name: "new.md", kind: "file" });
    await listings.rename({ path: "docs/a.md", name: "b.md" });
    await listings.duplicate("docs/a.md");
    await listings.remove("top.md");
    expect(client.createFileEntry).toHaveBeenCalledWith({
      cwd: "/w",
      parentPath: "docs",
      name: "new.md",
      kind: "file",
    });
    expect(client.renameFileEntry).toHaveBeenCalledWith({
      cwd: "/w",
      path: "docs/a.md",
      name: "b.md",
    });
    expect(client.duplicateFileEntry).toHaveBeenCalledWith({ cwd: "/w", path: "docs/a.md" });
    expect(client.deleteFileEntry).toHaveBeenCalledWith({ cwd: "/w", path: "top.md" });
    expect(client.listDirectory.mock.calls.map(([, path]) => path)).toEqual([
      "docs",
      "docs",
      "docs",
      ".",
    ]);
  });

  test("a refused change lists nothing again and answers the refusal", async () => {
    const { client, listings } = changingHost(false);
    await expect(listings.remove("docs/a.md")).resolves.toMatchObject({ success: false });
    expect(client.listDirectory).not.toHaveBeenCalled();
  });

  test("answers nothing without a connection", async () => {
    const listings = workspaceListings({ client: signal(null), cwd: "/w" });
    await expect(listings.duplicate("a.md")).resolves.toBeNull();
  });
});

test("a workspace's preferences are kept under its ID, or else its root", () => {
  expect(buildWorkspaceExplorerStateKey({ workspaceId: " w1 ", workspaceRoot: "/r" })).toBe(
    "workspace:w1",
  );
  expect(buildWorkspaceExplorerStateKey({ workspaceRoot: " /r " })).toBe("root:/r");
  expect(buildWorkspaceExplorerStateKey({ workspaceRoot: "  " })).toBeNull();
});
