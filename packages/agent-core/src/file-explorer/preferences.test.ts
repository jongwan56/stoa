/** @vitest-environment jsdom */
import { beforeEach, expect, test, vi } from "vitest";

const key = "@stoa:explorer";

/** The preferences as a new page load finds them. */
async function load() {
  vi.resetModules();
  return import("@stoa/agent-core/explorer-preferences");
}

const saved = () => JSON.parse(localStorage.getItem(key) ?? "null");

beforeEach(() => localStorage.clear());

test("a new browser shows names first, hidden files, and each workspace's root open", async () => {
  const prefs = await load();
  expect(prefs.explorerSort()).toBe("name");
  expect(prefs.explorerShowsHiddenFiles()).toBe(true);
  expect(prefs.explorerOpenFolders("ws")).toBeUndefined();
  prefs.setExplorerOpenFolders("ws", (open) => [...open, "src"]);
  expect(prefs.explorerOpenFolders("ws")).toEqual([".", "src"]);
});

test("keeps each choice for the next page load", async () => {
  const prefs = await load();
  prefs.setExplorerOpenFolders("ws", [".", "docs"]);
  prefs.toggleExplorerHiddenFiles();
  prefs.setExplorerSort("modified");
  expect(saved()).toEqual({
    openFolders: { ws: [".", "docs"] },
    sort: "modified",
    showHidden: false,
  });
  const next = await load();
  expect(next.explorerOpenFolders("ws")).toEqual([".", "docs"]);
  expect(next.explorerSort()).toBe("modified");
  expect(next.explorerShowsHiddenFiles()).toBe(false);
});

test("a field that does not read falls back alone", async () => {
  localStorage.setItem(key, JSON.stringify({ openFolders: { ws: ["src"] }, sort: "date" }));
  const prefs = await load();
  expect(prefs.explorerOpenFolders("ws")).toEqual(["src"]);
  expect(prefs.explorerSort()).toBe("name");
});

test("an unchanged choice writes nothing", async () => {
  const prefs = await load();
  const setItem = vi.spyOn(Storage.prototype, "setItem");
  prefs.setExplorerSort("name");
  prefs.setExplorerOpenFolders("ws", ["."]);
  expect(setItem).not.toHaveBeenCalled();
  setItem.mockRestore();
});
