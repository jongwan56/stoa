/**
 * Which folders of a workspace's explorer are open and how its rows read, from the preferences this
 * browser keeps (`explorer-preferences`): the open folders per workspace, the sort and
 * whether hidden files show. Opening the explorer, and each new connection of its Pane, lists the
 * saved open folders again, and those that no longer list are forgotten. A refresh belongs to the
 * workspace on its Host, so an explorer opened meanwhile shows it running too.
 */
import {
  type ExplorerSort,
  explorerOpenFolders,
  explorerShowsHiddenFiles,
  explorerSort,
  setExplorerOpenFolders,
  setExplorerSort,
  toggleExplorerHiddenFiles,
} from "@stoa/agent-core/explorer-preferences";
import {
  isHiddenPath,
  relistOpenFolders,
  reopenFolders,
  settleOpenFolders,
  type TreeRow,
  treeRows,
  withFolder,
} from "@stoa/agent-core/explorer-tree";
import {
  type ExplorerDirectory,
  SUPERSEDED,
  type WorkspaceListings,
} from "@stoa/agent-core/file-explorer";
import { isWithinExplorerDirectory } from "@stoa/agent-core/local-file-path";
import { paneResources } from "@stoa/agent-core/pane-resources";
import { type Accessor, computed, effect, onCleanup, untrack } from "@stoa/view";

/** The sort the sort control turns to next. */
const NEXT_SORT: Record<ExplorerSort, ExplorerSort> = {
  name: "modified",
  modified: "size",
  size: "name",
};

export interface OpenFolders {
  rows: Accessor<TreeRow[]>;
  /** The open folders, the workspace among them. */
  open: Accessor<ReadonlySet<string>>;
  sort: Accessor<ExplorerSort>;
  showsHidden: Accessor<boolean>;
  refreshing: Accessor<boolean>;
  toggle(path: string): void;
  /** Closes a folder and every folder inside it. */
  collapse(path: string): void;
  /** Lists the workspace and its open folders again, as opening the explorer does. */
  reopen(): void;
  nextSort(): void;
  toggleHidden(): void;
  refresh(): void;
}

/** The open folders of the workspace `workspaceKey`, in the current scope. */
export function openFolders(input: {
  serverId: string;
  workspaceKey: string;
  listings: WorkspaceListings;
  /** The Pane's connection: each new one lists the open folders again. */
  connection: Accessor<unknown>;
}): OpenFolders {
  const { workspaceKey, listings } = input;
  const saved = computed(() => explorerOpenFolders(workspaceKey));
  const open = computed<ReadonlySet<string>>(() => {
    const paths = saved();
    return new Set(paths?.length ? paths : ["."]);
  });

  // Each reopening supersedes the one before it, and leaving the explorer supersedes the last.
  let generation = 0;
  onCleanup(() => {
    generation += 1;
  });
  async function reopen(listed?: ExplorerDirectory) {
    const mine = ++generation;
    const before = untrack(open);
    const showHidden = untrack(explorerShowsHiddenFiles);
    const workspace = listed ?? (await listings.list("."));
    if (!workspace || workspace === SUPERSEDED || mine !== generation) return;
    const reopened = await reopenFolders({
      workspace,
      open: before,
      showHidden,
      list: listings.list,
    });
    if (reopened === SUPERSEDED || mine !== generation) return;
    // Hidden folders kept open stay open for when hidden files show again.
    if (!showHidden) for (const path of before) if (isHiddenPath(path)) reopened.push(path);
    setExplorerOpenFolders(workspaceKey, (now) =>
      settleOpenFolders(before, new Set(now), reopened),
    );
  }
  effect(() => {
    input.connection();
    untrack(() => void reopen());
  });

  const refreshKey = ["fileExplorerRefresh", input.serverId, workspaceKey];
  return {
    rows: computed(() =>
      treeRows({
        folders: listings.folders(),
        open: open(),
        sort: explorerSort(),
        showHidden: explorerShowsHiddenFiles(),
      }),
    ),
    open,
    sort: explorerSort,
    showsHidden: explorerShowsHiddenFiles,
    refreshing: computed(() => paneResources.read(refreshKey).loading),
    toggle(path) {
      const opening = !untrack(saved)?.includes(path);
      setExplorerOpenFolders(workspaceKey, (paths) => withFolder(paths, path, opening));
      if (opening && !untrack(listings.folders).has(path)) void listings.list(path);
    },
    collapse(path) {
      setExplorerOpenFolders(workspaceKey, (paths) =>
        paths.filter((folder) => !isWithinExplorerDirectory(folder, path)),
      );
    },
    reopen: () => void reopen(),
    nextSort: () => setExplorerSort(NEXT_SORT[untrack(explorerSort)]),
    toggleHidden() {
      const workspace = untrack(listings.folders).get(".");
      toggleExplorerHiddenFiles();
      // Hidden folders kept open while hidden files were hidden can be listed now.
      if (untrack(explorerShowsHiddenFiles) && workspace) void reopen(workspace);
    },
    refresh() {
      const relist = async () => {
        await relistOpenFolders({
          open: untrack(open),
          showHidden: untrack(explorerShowsHiddenFiles),
          list: listings.list,
          reset: listings.reset,
        });
        return null;
      };
      void paneResources.fetch({ key: refreshKey, load: relist }, { fresh: true }).catch(() => {});
    },
  };
}
