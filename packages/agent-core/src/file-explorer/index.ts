/**
 * What the file explorer knows of one workspace on its Host: the folders listed so far, the folders
 * being listed, the last listing that failed and the entry the user picked, all as signals; and the
 * entry changes the explorer asks the Host for, after each of which the changed folder is listed
 * again. A listing that a newer listing of the same folder, or a reset, overtook is dropped.
 */
import { text } from "@stoa/agent-core/i18n/text";
import { toErrorMessage } from "@stoa/agent-core/request-error";
import { type Accessor, batch, signal, untrack } from "@stoa/view/reactive";
import type { StoaDaemonClient } from "../client";
import { parentExplorerPath } from "../local-file-path";

export interface ExplorerEntry {
  name: string;
  /** Relative to the workspace, `/`-separated. */
  path: string;
  kind: "file" | "directory";
  size: number;
  modifiedAt: string;
}

export interface ExplorerDirectory {
  path: string;
  entries: ExplorerEntry[];
}

/** What a listing answers when a newer listing of its folder, or a reset, overtook it. */
export const SUPERSEDED = Symbol("superseded listing");

/** A listing's answer: the folder, `null` when it failed, or {@link SUPERSEDED}. */
export type Listed = ExplorerDirectory | null | typeof SUPERSEDED;

export interface ListingFailure {
  path: string;
  message: string;
}

type Reply<Ask extends keyof StoaDaemonClient> = StoaDaemonClient[Ask] extends (
  ...args: never[]
) => Promise<infer Answer>
  ? Answer
  : never;

export interface WorkspaceListings {
  /** The folders listed so far, by path (`.` is the workspace). */
  readonly folders: Accessor<ReadonlyMap<string, ExplorerDirectory>>;
  /** The folders being listed. */
  readonly pending: Accessor<ReadonlySet<string>>;
  /** The last listing that failed, until another listing starts. */
  readonly failure: Accessor<ListingFailure | null>;
  /** The entry the user picked. */
  readonly selected: Accessor<string | null>;
  select(path: string | null): void;
  list(path: string): Promise<Listed>;
  /** Drops every listing under way and every folder but `keep`, ahead of listing them again. */
  reset(keep: readonly string[]): void;
  /** Each change answers the Host's reply, or `null` without a connection to ask on. */
  create(entry: {
    parentPath: string;
    name: string;
    kind: ExplorerEntry["kind"];
  }): Promise<Reply<"createFileEntry"> | null>;
  rename(entry: { path: string; name: string }): Promise<Reply<"renameFileEntry"> | null>;
  duplicate(path: string): Promise<Reply<"duplicateFileEntry"> | null>;
  remove(path: string): Promise<Reply<"deleteFileEntry"> | null>;
}

/**
 * The listings of the workspace at `cwd`, asked through the Pane's client while it is connected.
 * `known` seeds folders already listed.
 */
export function workspaceListings(
  host: { client: Accessor<StoaDaemonClient | null>; cwd: string },
  known: Iterable<readonly [string, ExplorerDirectory]> = [],
): WorkspaceListings {
  const folders = signal<ReadonlyMap<string, ExplorerDirectory>>(new Map(known));
  const failure = signal<ListingFailure | null>(null);
  const selected = signal<string | null>(null);
  // The latest listing of each folder; an answer to any other is stale.
  const latest = new Map<string, object>();
  const pending = signal<ReadonlySet<string>>(new Set());
  const showPending = () => pending.set(new Set(latest.keys()));

  async function list(requested: string): Promise<Listed> {
    const path = requested || ".";
    const ticket = {};
    latest.set(path, ticket);
    batch(() => {
      showPending();
      failure.set(null);
    });
    let folder: ExplorerDirectory;
    try {
      const client = untrack(host.client);
      if (!client) throw new Error(text("workspace.fileExplorer.errors.hostDisconnected"));
      folder = await client.listDirectory(host.cwd, path);
    } catch (error) {
      if (latest.get(path) !== ticket) return SUPERSEDED;
      latest.delete(path);
      batch(() => {
        showPending();
        failure.set({ path, message: toErrorMessage(error) });
      });
      return null;
    }
    if (latest.get(path) !== ticket) return SUPERSEDED;
    latest.delete(path);
    batch(() => {
      showPending();
      folders.set(new Map(folders.peek()).set(folder.path, folder));
    });
    return folder;
  }

  /** Asks the Host for a change and, once it succeeds, lists the folder it changed again. */
  async function change<Answer extends { success: boolean }>(
    folder: string,
    ask: (client: StoaDaemonClient) => Promise<Answer>,
  ): Promise<Answer | null> {
    const client = untrack(host.client);
    if (!client) return null;
    const answer = await ask(client);
    if (answer.success) await list(folder);
    return answer;
  }

  const { cwd } = host;
  return {
    folders,
    pending,
    failure,
    selected,
    select: (path) => selected.set(path),
    list,
    reset(keep) {
      latest.clear();
      const kept = new Set(keep);
      batch(() => {
        folders.set(new Map([...folders.peek()].filter(([path]) => kept.has(path))));
        pending.set(new Set());
        failure.set(null);
      });
    },
    create: (entry) =>
      change(entry.parentPath, (client) => client.createFileEntry({ cwd, ...entry })),
    rename: (entry) =>
      change(parentExplorerPath(entry.path), (client) => client.renameFileEntry({ cwd, ...entry })),
    duplicate: (path) =>
      change(parentExplorerPath(path), (client) => client.duplicateFileEntry({ cwd, path })),
    remove: (path) =>
      change(parentExplorerPath(path), (client) => client.deleteFileEntry({ cwd, path })),
  };
}

/**
 * The key a workspace's explorer preferences (its open folders) are kept under: its workspace ID,
 * or its root directory.
 */
export function buildWorkspaceExplorerStateKey({
  workspaceId,
  workspaceRoot,
}: {
  workspaceId?: string | null;
  workspaceRoot?: string | null;
}): string | null {
  const byId = workspaceId?.trim();
  if (byId) return `workspace:${byId}`;
  const byRoot = workspaceRoot?.trim();
  return byRoot ? `root:${byRoot}` : null;
}
