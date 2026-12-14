/**
 * The explorer's tree, worked out from the folders listed so far: which entries show and in what
 * order, and which of the saved open folders to list again as the explorer opens or refreshes.
 * Hidden entries are those whose name starts with a dot.
 */
import type { ExplorerSort } from "./explorer-preferences";
import {
  type ExplorerDirectory,
  type ExplorerEntry,
  type Listed,
  SUPERSEDED,
} from "./file-explorer";

/** How many levels below the workspace an opening explorer lists saved open folders. */
export const REOPEN_DEPTH = 5;

/** An entry the tree shows, `depth` levels below the workspace. */
export interface TreeRow {
  entry: ExplorerEntry;
  depth: number;
}

const isHiddenName = (name: string) => name.startsWith(".") && name !== "." && name !== "..";

/** Whether a workspace path lies in or is a hidden entry. */
export function isHiddenPath(path: string): boolean {
  return path.split("/").some(isHiddenName);
}

export function shownEntries(entries: readonly ExplorerEntry[], showHidden: boolean) {
  return showHidden ? entries : entries.filter((entry) => !isHiddenName(entry.name));
}

/** What a sort compares besides the name: the newest or the largest comes first. */
const measures: Record<ExplorerSort, ((entry: ExplorerEntry) => number) | null> = {
  name: null,
  modified: (entry) => Date.parse(entry.modifiedAt),
  size: (entry) => entry.size,
};

/** Folders first, then by the sort: name, newest first, or largest first. */
export function orderEntries(
  entries: readonly ExplorerEntry[],
  sort: ExplorerSort,
): ExplorerEntry[] {
  const measure = measures[sort];
  const keyed = entries.map((entry) => ({
    entry,
    folder: entry.kind === "directory" ? 0 : 1,
    measure: measure?.(entry) ?? 0,
  }));
  keyed.sort(
    (a, b) =>
      a.folder - b.folder ||
      (measure ? b.measure - a.measure : a.entry.name.localeCompare(b.entry.name)),
  );
  return keyed.map(({ entry }) => entry);
}

/**
 * The rows of the tree, depth first: the workspace's entries and, under each open folder that has
 * been listed, its own. A folder is entered once even if listings loop back to it, and the walk keeps
 * its own stack, so a deep or very wide tree costs no call frames.
 */
export function treeRows(tree: {
  folders: ReadonlyMap<string, ExplorerDirectory>;
  open: ReadonlySet<string>;
  sort: ExplorerSort;
  showHidden: boolean;
}): TreeRow[] {
  const workspace = tree.folders.get(".");
  if (!workspace) return [];
  const children = (folder: ExplorerDirectory) =>
    orderEntries(shownEntries(folder.entries, tree.showHidden), tree.sort);
  const rows: TreeRow[] = [];
  const entered = new Set(["."]);
  const stack = [{ entries: children(workspace), next: 0 }];
  while (stack.length > 0) {
    const level = stack[stack.length - 1] as (typeof stack)[number];
    const entry = level.entries[level.next];
    if (!entry) {
      stack.pop();
      continue;
    }
    level.next += 1;
    rows.push({ entry, depth: stack.length - 1 });
    const folder = entry.kind === "directory" && tree.open.has(entry.path) ? entry.path : null;
    if (folder === null || entered.has(folder)) continue;
    const listed = tree.folders.get(folder);
    if (!listed) continue;
    entered.add(folder);
    stack.push({ entries: children(listed), next: 0 });
  }
  return rows;
}

/**
 * Lists again the saved open folders that show under the workspace, level by level down to
 * {@link REOPEN_DEPTH}; a folder whose parent is closed, hidden or gone stays unlisted. Answers the
 * folders it reopened, the workspace first, or {@link SUPERSEDED} once a newer listing overtook one.
 */
export async function reopenFolders(input: {
  workspace: ExplorerDirectory;
  open: ReadonlySet<string>;
  showHidden: boolean;
  list(path: string): Promise<Listed>;
}): Promise<string[] | typeof SUPERSEDED> {
  const reopened = ["."];
  const asked = new Set(["."]);
  let level = [input.workspace];
  for (let depth = 0; depth < REOPEN_DEPTH && level.length > 0; depth += 1) {
    const listings: Promise<Listed>[] = [];
    for (const folder of level)
      for (const entry of shownEntries(folder.entries, input.showHidden)) {
        const wanted = entry.kind === "directory" && input.open.has(entry.path);
        if (!wanted || asked.has(entry.path)) continue;
        asked.add(entry.path);
        listings.push(input.list(entry.path));
      }
    level = [];
    for (const listed of await Promise.all(listings)) {
      if (listed === SUPERSEDED) return SUPERSEDED;
      if (listed === null) continue;
      reopened.push(listed.path);
      level.push(listed);
    }
  }
  return reopened;
}

/**
 * The open folders once a reopening is done: the folders it reopened, less those the user closed
 * while it ran, and the folders the user opened meanwhile. `saved` were the open folders as it
 * started and `now` are the open folders as it ends.
 */
export function settleOpenFolders(
  saved: ReadonlySet<string>,
  now: ReadonlySet<string>,
  reopened: readonly string[],
): string[] {
  const settled = new Set<string>();
  for (const path of reopened) if (now.has(path) || !saved.has(path)) settled.add(path);
  for (const path of now) if (!saved.has(path)) settled.add(path);
  return [...settled];
}

/** `paths` with `folder` opened or closed. */
export function withFolder(paths: readonly string[], folder: string, open: boolean): string[] {
  const next = new Set(paths);
  if (open) next.add(folder);
  else next.delete(folder);
  return [...next];
}

/**
 * Lists the workspace and its open folders (the hidden ones only while hidden files show) again,
 * dropping every other folder listed so far and every listing under way.
 */
export async function relistOpenFolders(input: {
  open: ReadonlySet<string>;
  showHidden: boolean;
  list(path: string): Promise<Listed>;
  reset(keep: readonly string[]): void;
}): Promise<void> {
  const paths = [...input.open].filter((path) => input.showHidden || !isHiddenPath(path));
  if (!input.open.has(".")) paths.unshift(".");
  input.reset(paths);
  await Promise.all(paths.map((path) => input.list(path)));
}
