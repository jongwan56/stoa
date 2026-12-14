/**
 * The Files explorer of a work Pane: the workspace's tree under its toolbar, with one menu for the
 * whole tree that offers the actions of the row asked for, or the workspace's own on its empty area.
 * Pressing a file opens it in a Pane of its own; pressing a folder opens or closes it.
 */

import { setStringAsync } from "@stoa/agent-core/clipboard";
import { isNarrowWindow } from "@stoa/agent-core/constants/layout";
import type { TreeRow } from "@stoa/agent-core/explorer-tree";
import { downloadHostFile } from "@stoa/agent-core/file-download";
import {
  buildWorkspaceExplorerStateKey,
  type ExplorerEntry,
  workspaceListings,
} from "@stoa/agent-core/file-explorer";
import { text } from "@stoa/agent-core/i18n/text";
import { isComposingKey } from "@stoa/agent-core/input-keyboard";
import { absoluteEntryPath, parentExplorerPath } from "@stoa/agent-core/local-file-path";
import { localFileManagerName, revealInFileManager } from "@stoa/agent-core/local-files";
import type { PaneModel } from "@stoa/agent-core/pane-model";
import type { Toaster } from "@stoa/agent-core/toast";
import { type Child, computed, For, onCleanup, Show, signal, untrack } from "@stoa/view";
import { ContextMenu, ContextMenuTrigger, MenuContent } from "../overlays/menu";
import { OverlayScrollbar } from "../scroll/overlay-scrollbar";
import { openFolders } from "./explorer-folders";
import { ExplorerRow, NameFieldRow } from "./explorer-row";
import { ExplorerNotice, ExplorerToolbar, ListingFailed, NothingShown } from "./explorer-surface";
import { FileActionItems, type FileActions, hasFileActions } from "./file-actions-menu";
import { type TreeEdit, treeEdits } from "./tree-edits";

export interface FileExplorerProps {
  model: PaneModel;
  toast: Toaster;
  serverId: string;
  /** The workspace's directory on the Host. */
  workspaceRoot: string;
  onOpenFile?(path: string): void;
  onOpenFileToSide?(path: string): void;
}

export function FileExplorerPane(props: FileExplorerProps): Child {
  const workspaceRoot = props.workspaceRoot.trim();
  const workspaceKey = buildWorkspaceExplorerStateKey({ workspaceRoot });
  if (!workspaceKey) return <ExplorerNotice loading={false} />;
  return <WorkspaceTree {...props} workspaceRoot={workspaceRoot} workspaceKey={workspaceKey} />;
}

/** A row of the tree as drawn: an entry, or the field naming an entry, under a key of its own. */
type TreeItem = { key: string; row: TreeRow } | { key: string; edit: TreeEdit; depth: number };

function WorkspaceTree(props: FileExplorerProps & { workspaceKey: string }): Child {
  const { model, serverId, workspaceRoot } = props;
  const listings = workspaceListings({ client: model.client, cwd: workspaceRoot });
  const folders = openFolders({
    serverId,
    workspaceKey: props.workspaceKey,
    listings,
    connection: model.client,
  });
  const edits = treeEdits({
    workspaceKey: props.workspaceKey,
    listings,
    toast: props.toast,
    openFile: (path) => props.onOpenFile?.(path),
  });
  const canEdit = computed(() => Boolean(model.features()?.fsEntryOps));
  const absolute = (entryPath: string) => absoluteEntryPath({ workspaceRoot, entryPath });

  async function reveal(path: string) {
    try {
      await revealInFileManager(absolute(path));
    } catch (cause) {
      props.toast.error(cause);
    }
  }

  /** What the menu offers for `entry`, or for the workspace's empty area. */
  function actionsFor(entry: ExplorerEntry | null): FileActions {
    const newHere = (folder: string) =>
      canEdit()
        ? {
            newFile: () => edits.create(folder, "file"),
            newFolder: () => edits.create(folder, "directory"),
          }
        : {};
    if (!entry) return { kind: "directory", ...newHere(".") };
    const { path, kind } = entry;
    const fileManager = localFileManagerName(serverId);
    const folder = kind === "directory";
    const toSide = props.onOpenFileToSide;
    return {
      kind,
      fileManagerName: fileManager,
      ...newHere(path),
      collapseFolder: folder && folders.open().has(path) ? () => folders.collapse(path) : undefined,
      openToSide: toSide && !folder ? () => toSide(path) : undefined,
      copyPath: () => void setStringAsync(absolute(path)),
      copyRelativePath: () => void setStringAsync(path),
      reveal: fileManager ? () => void reveal(path) : undefined,
      download: folder
        ? undefined
        : () => downloadHostFile({ serverId, workspaceRoot, path }, props.toast),
      rename: canEdit() ? () => edits.rename(entry) : undefined,
      duplicate: model.features()?.fsEntryDuplicate ? () => void edits.duplicate(entry) : undefined,
      remove: canEdit() ? () => void edits.remove(entry) : undefined,
    };
  }

  const failure = listings.failure;
  const phase = computed(() => {
    if (failure()) return "failed";
    const waiting = !listings.folders().has(".") && listings.pending().has(".");
    return waiting ? "loading" : "tree";
  });
  return () => {
    switch (phase()) {
      case "failed":
        return untrack(() => (
          <ListingFailed
            message={() => failure()?.message ?? ""}
            canGoBack={computed(() => listings.selected() !== null)}
            onRetry={() => {
              const path = untrack(failure)?.path ?? ".";
              if (path === ".") folders.reopen();
              else void listings.list(path);
            }}
            onBack={() => {
              listings.select(null);
              folders.reopen();
            }}
          />
        ));
      case "loading":
        return <ExplorerNotice loading />;
      default:
        return untrack(() => <Tree />);
    }
  };

  function Tree(): Child {
    const serials = new WeakMap<TreeEdit, number>();
    let serial = 0;
    const editKey = (edit: TreeEdit) => {
      if (!serials.has(edit)) serials.set(edit, ++serial);
      return `edit\n${serials.get(edit)}`;
    };
    const items = computed<TreeItem[]>(() => {
      const rows = folders.rows();
      const edit = edits.pending();
      const drawn: TreeItem[] = rows.map((row) =>
        edit?.type === "rename" && edit.entry.path === row.entry.path
          ? { key: editKey(edit), edit, depth: row.depth }
          : { key: `${row.entry.kind}\n${row.entry.path}`, row },
      );
      if (edit?.type === "create") {
        // A new entry is named first in its folder, or first in the workspace.
        const parent = rows.findIndex((row) => row.entry.path === edit.parentPath);
        const depth = parent < 0 ? 0 : (rows[parent] as TreeRow).depth + 1;
        drawn.splice(parent + 1, 0, { key: editKey(edit), edit, depth });
      }
      return drawn;
    });
    const byParent = computed(() => {
      const groups = new Map<string, TreeItem[]>();
      for (const item of items()) {
        const parent =
          "row" in item
            ? parentExplorerPath(item.row.entry.path)
            : item.edit.type === "create"
              ? item.edit.parentPath
              : parentExplorerPath(item.edit.entry.path);
        const siblings = groups.get(parent);
        if (siblings) siblings.push(item);
        else groups.set(parent, [item]);
      }
      return groups;
    });
    const visibleRows = computed(() =>
      items().flatMap((item) => ("row" in item ? [item.row] : [])),
    );
    const activePath = signal<string | null>(null);
    const tabStop = computed(() => {
      const rows = visibleRows();
      for (const path of [activePath(), listings.selected()]) {
        if (path !== null && rows.some(({ entry }) => entry.path === path)) return path;
      }
      return rows[0]?.entry.path;
    });
    const rowElements = new Map<string, HTMLElement>();
    const focusRow = (path: string | undefined) => {
      if (path === undefined) return;
      const element = rowElements.get(path);
      element?.focus({ preventScroll: true });
      element?.firstElementChild?.scrollIntoView({ block: "nearest" });
    };
    const empty = computed(() => items().length === 0);
    // The wide layout draws its own thumb over the list.
    const thumb = computed(() => !isNarrowWindow() && !empty());
    const scroller = signal<HTMLElement | null>(null);

    // The menu shows the actions of what it was asked for: the row a secondary click reached, or
    // the empty area. It opens only when that has any.
    let asked: ExplorerEntry | null = null;
    const target = signal<ExplorerEntry | null>(null);
    const menuOpen = signal(false);
    const changeMenu = (open: boolean) => {
      if (open) target.set(asked);
      menuOpen.set(open && hasFileActions(actionsFor(asked)));
    };

    const press = (entry: ExplorerEntry) => {
      listings.select(entry.path);
      if (entry.kind === "directory") folders.toggle(entry.path);
      else props.onOpenFile?.(entry.path);
    };
    let prefix = "";
    let lastType = 0;
    const navigate = (event: KeyboardEvent, row: TreeRow) => {
      if (event.altKey || event.ctrlKey || event.metaKey || isComposingKey(event)) return;
      const { entry, depth } = row;
      const { path, kind } = entry;
      const rows = untrack(visibleRows);
      const index = rows.findIndex(({ entry }) => entry.path === path);
      const next = rows[index + 1];
      const open = untrack(folders.open).has(path);
      switch (event.key) {
        case "ArrowDown":
          focusRow(next?.entry.path);
          break;
        case "ArrowUp":
          focusRow(rows[index - 1]?.entry.path);
          break;
        case "Home":
          focusRow(rows[0]?.entry.path);
          break;
        case "End":
          focusRow(rows.at(-1)?.entry.path);
          break;
        case "ArrowRight":
          if (kind === "directory" && !open) folders.toggle(path);
          else if (next?.depth === depth + 1) focusRow(next.entry.path);
          break;
        case "ArrowLeft":
          if (kind === "directory" && open) folders.toggle(path);
          else if (depth > 0) focusRow(parentExplorerPath(path));
          break;
        case "Enter":
        case " ":
          if (!event.repeat) press(entry);
          break;
        default: {
          if (event.key.length !== 1) return;
          const char = event.key.toLocaleLowerCase();
          prefix = event.timeStamp - lastType < 500 && prefix !== char ? prefix + char : char;
          lastType = event.timeStamp;
          const matches = (candidate: TreeRow) =>
            candidate.entry.name.toLocaleLowerCase().startsWith(prefix);
          const match = rows.slice(index + 1).find(matches) ?? rows.find(matches);
          focusRow(match?.entry.path);
        }
      }
      event.preventDefault();
      event.stopPropagation();
    };
    const childrenOf = (path: string): Child => (
      <For each={() => byParent().get(path) ?? []} keyBy={(item) => item.key}>
        {(item) => drawItem(untrack(item))}
      </For>
    );
    const childGroup = (path: string): Child => (
      <Show when={() => byParent().has(path)}>
        {/* biome-ignore lint/a11y/useSemanticElements: this group holds child treeitems. */}
        <div role="group">{childrenOf(path)}</div>
      </Show>
    );
    const drawItem = (item: TreeItem): Child => {
      if ("row" in item) {
        const { entry, depth } = item.row;
        const { path } = entry;
        return (
          <ExplorerRow
            entry={entry}
            depth={depth}
            selected={computed(() => listings.selected() === path)}
            open={computed(() => folders.open().has(path))}
            listing={computed(() => listings.pending().has(path))}
            tabbable={() => tabStop() === path}
            ref={(element) => {
              rowElements.set(path, element);
              onCleanup(() => rowElements.delete(path));
            }}
            onFocus={() => activePath.set(path)}
            onKeyDown={(event) => navigate(event, item.row)}
            onPress={press}
            onHold={(held) => listings.select(held.path)}
            onMenu={(asking) => {
              listings.select(asking.path);
              asked = asking;
            }}
          >
            {entry.kind === "directory" ? childGroup(path) : null}
          </ExplorerRow>
        );
      }
      const { edit, depth } = item;
      const renamed = edit.type === "rename" ? edit.entry : null;
      return (
        <NameFieldRow
          depth={depth}
          kind={renamed?.kind ?? (edit as Extract<TreeEdit, { type: "create" }>).kind}
          current={renamed?.name}
          open={renamed?.kind === "directory" ? () => folders.open().has(renamed.path) : undefined}
          onCommit={(name) => void edits.submit(edit, name)}
          onCancel={() => edits.cancel(edit)}
        >
          {renamed?.kind === "directory" ? childGroup(renamed.path) : null}
        </NameFieldRow>
      );
    };

    const list = (): Child => {
      onCleanup(() => scroller.set(null));
      return (
        <div
          ref={(element) => scroller.set(element)}
          class="flex-1 min-h-0 overflow-x-hidden overflow-y-auto"
          // The overlay scrollbar stands in for the browser's on the wide layout.
          style={() => (isNarrowWindow() ? undefined : { "scrollbar-width": "none" })}
        >
          <div
            role="tree"
            aria-label={text("workspace.fileExplorer.title")}
            class="flex min-h-full flex-col pt-2 pb-4"
            onFocusOut={(event) => {
              if (
                !(event.relatedTarget instanceof Node) ||
                !event.currentTarget.contains(event.relatedTarget)
              )
                activePath.set(null);
            }}
          >
            {childrenOf(".")}
          </div>
        </div>
      );
    };

    return (
      // biome-ignore lint/a11y/noStaticElementInteractions: the tree shows its own context menu.
      <div class="flex min-h-0 flex-1 flex-col" onContextMenu={(event) => event.preventDefault()}>
        <div class="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <ExplorerToolbar
            sort={folders.sort}
            showsHidden={folders.showsHidden}
            refreshing={folders.refreshing}
            canCreate={canEdit}
            onSort={folders.nextSort}
            onToggleHidden={folders.toggleHidden}
            onRefresh={folders.refresh}
            onCreate={(kind) => edits.create(".", kind)}
          />
          <ContextMenu open={menuOpen} onOpenChange={changeMenu}>
            <ContextMenuTrigger>
              {(trigger) => (
                <div
                  ref={trigger.ref}
                  class="relative flex min-h-0 flex-1 flex-col"
                  // Runs before the row's own handler, which names the row it reached.
                  onContextMenuCapture={() => {
                    asked = null;
                  }}
                >
                  {() =>
                    empty()
                      ? untrack(() => <NothingShown showsHidden={folders.showsHidden} />)
                      : untrack(list)
                  }
                  {() =>
                    thumb()
                      ? untrack(() => (
                          <OverlayScrollbar scroller={scroller} onUserScrollUp={() => {}} />
                        ))
                      : null
                  }
                </div>
              )}
            </ContextMenuTrigger>
            <MenuContent align="start" width={220}>
              {() => <FileActionItems actions={actionsFor(target())} />}
            </MenuContent>
          </ContextMenu>
        </div>
      </div>
    );
  }
}
