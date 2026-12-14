/**
 * The changes the explorer makes to a workspace's entries: naming a new file or folder, renaming,
 * duplicating and deleting. Only one name is edited at a time, in a field in the tree; what the Host
 * refuses or fails at shows as a toast. A change the Host answers after the explorer has gone still
 * keeps the saved open folders right, but selects and opens nothing.
 */

import { agentText } from "@stoa/agent-core/agent-text";
import { setExplorerOpenFolders } from "@stoa/agent-core/explorer-preferences";
import { withFolder } from "@stoa/agent-core/explorer-tree";
import type { ExplorerEntry, WorkspaceListings } from "@stoa/agent-core/file-explorer";
import { text } from "@stoa/agent-core/i18n/text";
import { isWithinExplorerDirectory } from "@stoa/agent-core/local-file-path";
import type { Toaster } from "@stoa/agent-core/toast";
import { confirmDialog } from "@stoa/agent-core/utils/confirm-dialog";
import type { AgentText } from "@stoa/agent-protocol/agent-types";
import { type Accessor, onCleanup, signal, untrack } from "@stoa/view";

/** A name being edited: a new entry's in `parentPath`, or an entry's new name. */
export type TreeEdit =
  | { type: "create"; parentPath: string; kind: ExplorerEntry["kind"] }
  | { type: "rename"; entry: ExplorerEntry };

export interface TreeEdits {
  pending: Accessor<TreeEdit | null>;
  /** Starts naming a new entry in `parentPath`, opening that folder to show where it goes. */
  create(parentPath: string, kind: ExplorerEntry["kind"]): void;
  rename(entry: ExplorerEntry): void;
  /** Drops the edit, or only `edit` when given. */
  cancel(edit?: TreeEdit): void;
  /** Applies `edit` with `name`, unless another edit took its place. */
  submit(edit: TreeEdit, name: string): Promise<void>;
  duplicate(entry: ExplorerEntry): Promise<void>;
  /** Asks first, then deletes. */
  remove(entry: ExplorerEntry): Promise<void>;
}

type Change = "create" | "rename" | "duplicate" | "delete";

/** Why the Host refused: its own words, or the explorer's for the change. */
function refusal(reply: { error?: string | null; errorText?: AgentText }, change: Change) {
  if (reply.error) return agentText(reply.errorText, reply.error);
  return text(`workspace.fileExplorer.errors.${change}Failed`);
}

const moved = (path: string, from: string, to: string) => to + path.slice(from.length);

export function treeEdits(input: {
  workspaceKey: string;
  listings: WorkspaceListings;
  toast: Toaster;
  openFile(path: string): void;
}): TreeEdits {
  const { workspaceKey, listings, toast } = input;
  const pending = signal<TreeEdit | null>(null);
  let present = true;
  onCleanup(() => {
    present = false;
  });
  const failed = (error: unknown) => {
    if (present) toast.error(error);
  };
  const refused = (reply: Parameters<typeof refusal>[0], change: Change) => {
    if (present) toast.error(refusal(reply, change));
  };

  async function name(edit: Extract<TreeEdit, { type: "create" }>, entryName: string) {
    const reply = await listings.create({
      parentPath: edit.parentPath,
      kind: edit.kind,
      name: entryName,
    });
    if (!reply) return;
    if (!reply.success) return refused(reply, "create");
    if (present && edit.kind === "file" && reply.path) {
      listings.select(reply.path);
      input.openFile(reply.path);
    }
  }

  async function rename(entry: ExplorerEntry, entryName: string) {
    if (entryName === entry.name) return;
    const reply = await listings.rename({ path: entry.path, name: entryName });
    if (!reply) return;
    const renamed = reply.success ? reply.renamedPath : null;
    if (!renamed) return refused(reply, "rename");
    if (entry.kind === "directory") {
      // Open folders inside it stay open under their new paths.
      const relisted: string[] = [];
      setExplorerOpenFolders(workspaceKey, (paths) =>
        paths.map((path) => {
          if (!isWithinExplorerDirectory(path, entry.path)) return path;
          relisted.push(moved(path, entry.path, renamed));
          return relisted[relisted.length - 1] as string;
        }),
      );
      await Promise.all(relisted.map((path) => listings.list(path)));
    }
    const chosen = untrack(listings.selected);
    if (!present || !chosen || !isWithinExplorerDirectory(chosen, entry.path)) return;
    const now = moved(chosen, entry.path, renamed);
    listings.select(now);
    if (entry.kind === "file") input.openFile(now);
  }

  return {
    pending,
    create(parentPath, kind) {
      if (parentPath !== ".") {
        setExplorerOpenFolders(workspaceKey, (paths) => withFolder(paths, parentPath, true));
        if (!untrack(listings.folders).has(parentPath)) void listings.list(parentPath);
      }
      pending.set({ type: "create", parentPath, kind });
    },
    rename: (entry) => pending.set({ type: "rename", entry }),
    cancel(edit) {
      if (edit === undefined || untrack(pending) === edit) pending.set(null);
    },
    async submit(edit, entryName) {
      if (untrack(pending) !== edit) return;
      pending.set(null);
      try {
        if (edit.type === "create") await name(edit, entryName);
        else await rename(edit.entry, entryName);
      } catch (error) {
        failed(error);
      }
    },
    async duplicate(entry) {
      try {
        const reply = await listings.duplicate(entry.path);
        if (!reply || !present) return;
        if (reply.success && reply.duplicatedPath) listings.select(reply.duplicatedPath);
        else refused(reply, "duplicate");
      } catch (error) {
        failed(error);
      }
    },
    async remove(entry) {
      const folder = entry.kind === "directory";
      const confirmed = await confirmDialog({
        title: text(`workspace.fileActions.confirmDelete.${folder ? "folderTitle" : "fileTitle"}`),
        message: text("workspace.fileActions.confirmDelete.message", { name: entry.name }),
        confirmLabel: text("workspace.fileActions.confirmDelete.confirm"),
        cancelLabel: text("workspace.fileActions.confirmDelete.cancel"),
        destructive: true,
      });
      if (!confirmed) return;
      try {
        const reply = await listings.remove(entry.path);
        if (!reply || !present) return;
        if (!reply.success) refused(reply, "delete");
        else if (untrack(listings.selected) === entry.path) listings.select(null);
      } catch (error) {
        failed(error);
      }
    },
  };
}
