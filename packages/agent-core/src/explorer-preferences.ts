/**
 * How this browser shows the file explorer: the folders open in each workspace, the sort order
 * and whether hidden files show. Kept in `localStorage` under `@stoa:explorer`.
 */
import { computed } from "@stoa/view/reactive";
import { z } from "zod";
import { persisted } from "./persisted";

/** What the explorer sorts a folder's entries by. */
export type ExplorerSort = "name" | "modified" | "size";
/** New open folders for a workspace, or how to make them from the current ones. */
export type OpenFoldersChange = string[] | ((open: string[]) => string[]);

/** `@stoa:explorer` as it is kept. A field that does not read falls back alone. */
const stored = z.object({
  /** By workspace key; a workspace never changed is absent. */
  openFolders: z.record(z.string(), z.array(z.string())).catch({}),
  sort: z.enum(["name", "modified", "size"]).catch("name"),
  showHidden: z.boolean().catch(true),
});
type ExplorerView = z.output<typeof stored>;

const view = persisted<ExplorerView>("@stoa:explorer", {
  read: (value) => stored.parse(typeof value === "object" && value !== null ? value : {}),
  write: (value) => value,
});

const sort = computed(() => view().sort);
const showHidden = computed(() => view().showHidden);

/** The folders open in a workspace, or `undefined` before any was opened there. */
export function explorerOpenFolders(workspaceKey: string): string[] | undefined {
  return view().openFolders[workspaceKey];
}

export function explorerSort(): ExplorerSort {
  return sort();
}

export function explorerShowsHiddenFiles(): boolean {
  return showHidden();
}

/** Sets a workspace's open folders; a workspace never set has its root open. */
export function setExplorerOpenFolders(workspaceKey: string, change: OpenFoldersChange) {
  const current = view.peek();
  const before = current.openFolders[workspaceKey] ?? ["."];
  const after = typeof change === "function" ? change(before) : change;
  if (after.length === before.length && after.every((path, i) => path === before[i])) return;
  view.set({ ...current, openFolders: { ...current.openFolders, [workspaceKey]: after } });
}

export function setExplorerSort(next: ExplorerSort) {
  const current = view.peek();
  if (current.sort !== next) view.set({ ...current, sort: next });
}

export function toggleExplorerHiddenFiles() {
  const current = view.peek();
  view.set({ ...current, showHidden: !current.showHidden });
}
