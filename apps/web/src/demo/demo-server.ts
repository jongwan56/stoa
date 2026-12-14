/**
 * The static demo's stand-in for the Server: it applies the shell's layout mutations to the
 * projection in the page, as the Server's domain does (`crates/domain`), and answers everything
 * that needs a Host with the demo notice. It also reports the demo agents' turn states, as the
 * Server relays a Host's.
 */
import { text } from "./demo-text";
import type { MutationCommand } from "../generated/v3-mutation.schema";
import type {
  AgentPaneStatus,
  AggregateChange,
  LayoutNode,
  Tab,
  Workspace,
} from "../generated/v3-server-message.schema";
import type { MutationReceipt } from "../generated/v3-http-api.schema";
import { type Projection, updateAgentStatus } from "../model";
import type { ProjectionSync } from "../projection-sync";
import type { MutationServer } from "../workspace-shell/workspace-mutations";
import { PROJECTS } from "./demo-data";

/** A command the demo cannot carry out without a Host. */
class NeedsHost extends Error {
  constructor() {
    super(text("demo.notice.hostRequired"));
  }
}

/** What a close took away, so its undo can put it back. */
type ClosedItem =
  | { kind: "workspace"; workspace: Workspace; tabs: Tab[]; position: number }
  | { kind: "tab"; tab: Tab; position: number }
  | { kind: "pane"; tab: Tab };

let shell: ProjectionSync | null = null;
const closed = new Map<string, ClosedItem>();

/** The mutation server the demo shell uses; it keeps the shell's projection for agent states. */
export function demoMutationServer(sync: ProjectionSync): MutationServer {
  shell = sync;
  return {
    async mutate({ targetDaemonId: _host, ...request }) {
      const state = sync.get();
      if (!state) throw new Error("The demo shell has no projection");
      let changes: AggregateChange[];
      try {
        changes = apply(state, request.command, request.mutationId);
      } catch (reason) {
        if (!(reason instanceof NeedsHost)) throw reason;
        return { status: "rejected", code: "demo", message: reason.message };
      }
      const sequence = state.sequence + 1;
      sync.apply({ sequence, changes, mutationId: request.mutationId });
      return {
        status: "applied",
        sequence,
        revisions: changes.map(({ aggregate, revision }) => ({ aggregate, revision })),
      } as MutationReceipt;
    },
    // Every mutation is answered at once, so none is ever left to look up.
    mutationResult: async () => null,
  };
}

/** Reports a demo agent's turn, as a Host's status reaches the shell. */
export function reportAgentState(
  paneId: string,
  change: Pick<AgentPaneStatus, "state"> & Partial<AgentPaneStatus>,
) {
  const state = shell?.get();
  if (!shell || !state) return;
  const previous = state.agentStatuses[paneId];
  const finished = change.state === "completed" || change.state === "interrupted";
  shell.update(
    updateAgentStatus(state, {
      ...previous,
      paneId,
      pendingQuestion: false,
      ...(finished
        ? {
            read: false,
            handled: false,
            completionKey: `${paneId}:${Date.now()}`,
            completedAt: Date.now(),
          }
        : {}),
      ...change,
    }),
  );
}

const replaceTab = (tab: Tab): AggregateChange => ({
  aggregate: { type: "tab", id: tab.id },
  operation: "replace",
  revision: tab.revision,
  value: { type: "tab", value: tab },
});
const deleteTab = (tab: Tab): AggregateChange => ({
  aggregate: { type: "tab", id: tab.id },
  operation: "delete",
  revision: tab.revision + 1,
});
const replaceWorkspace = (workspace: Workspace): AggregateChange => ({
  aggregate: { type: "workspace", id: workspace.id },
  operation: "replace",
  revision: workspace.revision,
  value: { type: "workspace", value: workspace },
});
const replaceIndex = (state: Projection, workspaceIds: string[]): AggregateChange => {
  const revision = state.workspaceIndex.revision + 1;
  return {
    aggregate: { type: "workspaceIndex" },
    operation: "replace",
    revision,
    value: { type: "workspaceIndex", value: { revision, workspaceIds } },
  };
};

function required<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`The demo has no ${what}`);
  return value;
}

const moved = (ids: readonly string[], id: string, position: number) => {
  const rest = ids.filter((item) => item !== id);
  rest.splice(Math.max(0, Math.min(position, rest.length)), 0, id);
  return rest;
};

function replaceLeaf(layout: LayoutNode, paneId: string, replacement: LayoutNode): LayoutNode {
  if (layout.type === "leaf") return layout.paneId === paneId ? replacement : layout;
  return {
    ...layout,
    first: replaceLeaf(layout.first, paneId, replacement),
    second: replaceLeaf(layout.second, paneId, replacement),
  };
}

function removeLeaf(layout: LayoutNode, paneId: string): LayoutNode | null {
  if (layout.type === "leaf") return layout.paneId === paneId ? null : layout;
  const first = removeLeaf(layout.first, paneId);
  const second = removeLeaf(layout.second, paneId);
  if (!first) return second;
  if (!second) return first;
  return { ...layout, first, second };
}

const withoutPane = (tab: Tab, paneId: string): Tab => {
  const panes = { ...tab.panes };
  delete panes[paneId];
  return {
    ...tab,
    panes,
    layout: required(removeLeaf(tab.layout, paneId) ?? undefined, "layout left"),
    revision: tab.revision + 1,
  };
};

/** What a new Pane opens: a Terminal or the Git Pane of its Workspace's project; a new Agent or a
 * browser needs a Host. */
function newPaneContent(
  state: Projection,
  workspaceId: string,
  content: { type: string } | undefined,
): Tab["panes"][string]["content"] {
  if (!content || content.type === "terminal") return { type: "terminal" };
  if (content.type !== "git") throw new NeedsHost();
  const name = state.workspaces[workspaceId]?.name;
  const project = Object.values(PROJECTS).find((path) => path.endsWith(`/${name}`));
  return { type: "git", path: project ?? "~" };
}

/** The aggregates `command` changes, as the Server would apply it. */
function apply(state: Projection, command: MutationCommand, mutationId: string): AggregateChange[] {
  const tabOf = (tabId: string) => required(state.tabs[tabId], `Tab ${tabId}`);
  const workspaceOf = (workspaceId: string) =>
    required(state.workspaces[workspaceId], `Workspace ${workspaceId}`);
  const withTabs = (workspace: Workspace, tabIds: string[]) =>
    replaceWorkspace({ ...workspace, tabIds, revision: workspace.revision + 1 });
  /** Closes the Tab a Pane left empty. */
  const removeTab = (tab: Tab) => {
    const workspace = workspaceOf(tab.workspaceId);
    return [
      deleteTab(tab),
      withTabs(
        workspace,
        workspace.tabIds.filter((id) => id !== tab.id),
      ),
    ];
  };
  switch (command.type) {
    case "workspaceCreate": {
      const workspace: Workspace = {
        id: command.workspaceId,
        daemonId: command.daemonId,
        name: command.name,
        revision: 0,
        tabIds: [command.tabId],
      };
      const tab: Tab = {
        id: command.tabId,
        workspaceId: workspace.id,
        name: "Terminal",
        revision: 0,
        layout: { type: "leaf", paneId: command.paneId },
        panes: { [command.paneId]: { id: command.paneId, content: { type: "terminal" } } },
      };
      return [
        replaceWorkspace(workspace),
        replaceTab(tab),
        replaceIndex(state, [...state.workspaceIndex.workspaceIds, workspace.id]),
      ];
    }
    case "workspaceRename": {
      const workspace = workspaceOf(command.workspaceId);
      return [
        replaceWorkspace({ ...workspace, name: command.name, revision: workspace.revision + 1 }),
      ];
    }
    case "workspaceReorder":
      return [
        replaceIndex(
          state,
          moved(state.workspaceIndex.workspaceIds, command.workspaceId, command.position),
        ),
      ];
    case "workspaceDelete": {
      const workspace = workspaceOf(command.workspaceId);
      const tabs = workspace.tabIds.map(tabOf);
      closed.set(mutationId, {
        kind: "workspace",
        workspace,
        tabs,
        position: state.workspaceIndex.workspaceIds.indexOf(workspace.id),
      });
      return [
        ...tabs.map(deleteTab),
        {
          aggregate: { type: "workspace", id: workspace.id },
          operation: "delete",
          revision: workspace.revision + 1,
        },
        replaceIndex(
          state,
          state.workspaceIndex.workspaceIds.filter((id) => id !== workspace.id),
        ),
      ];
    }
    case "tabCreate": {
      const workspace = workspaceOf(command.workspaceId);
      const tab: Tab = {
        id: command.tabId,
        workspaceId: workspace.id,
        name: command.name,
        revision: 0,
        layout: { type: "leaf", paneId: command.paneId },
        panes: {
          [command.paneId]: {
            id: command.paneId,
            content: newPaneContent(state, workspace.id, command.content),
          },
        },
      };
      return [replaceTab(tab), withTabs(workspace, [...workspace.tabIds, tab.id])];
    }
    case "tabRename": {
      const tab = tabOf(command.tabId);
      return [replaceTab({ ...tab, name: command.name, revision: tab.revision + 1 })];
    }
    case "tabReorder": {
      const workspace = workspaceOf(command.workspaceId);
      return [withTabs(workspace, moved(workspace.tabIds, command.tabId, command.position))];
    }
    case "tabDelete": {
      const tab = tabOf(command.tabId);
      closed.set(mutationId, {
        kind: "tab",
        tab,
        position: workspaceOf(tab.workspaceId).tabIds.indexOf(tab.id),
      });
      return removeTab(tab);
    }
    case "tabSplitPane": {
      const tab = tabOf(command.tabId);
      const content = newPaneContent(state, tab.workspaceId, command.content);
      return [
        replaceTab({
          ...tab,
          panes: { ...tab.panes, [command.newPaneId]: { id: command.newPaneId, content } },
          layout: replaceLeaf(tab.layout, command.paneId, {
            type: "split",
            axis: command.axis,
            ratio: command.ratio,
            first: { type: "leaf", paneId: command.paneId },
            second: { type: "leaf", paneId: command.newPaneId },
          }),
          revision: tab.revision + 1,
        }),
      ];
    }
    case "tabClosePane": {
      const tab = tabOf(command.tabId);
      closed.set(mutationId, { kind: "pane", tab });
      if (Object.keys(tab.panes).length === 1) return removeTab(tab);
      return [replaceTab(withoutPane(tab, command.paneId))];
    }
    case "tabResizeSplit": {
      const tab = tabOf(command.tabId);
      return [replaceTab({ ...tab, layout: command.layout, revision: tab.revision + 1 })];
    }
    case "tabMovePane": {
      const source = tabOf(command.sourceTabId);
      const target = tabOf(command.targetTabId);
      const pane = required(source.panes[command.paneId], `Pane ${command.paneId}`);
      const movedLeaf: LayoutNode = { type: "leaf", paneId: pane.id };
      const targetLeaf: LayoutNode = { type: "leaf", paneId: command.targetPaneId };
      const nextTarget = replaceTab({
        ...target,
        panes: { ...target.panes, [pane.id]: pane },
        layout: replaceLeaf(target.layout, command.targetPaneId, {
          type: "split",
          axis: command.axis,
          ratio: 5000,
          first: command.before ? movedLeaf : targetLeaf,
          second: command.before ? targetLeaf : movedLeaf,
        }),
        revision: target.revision + 1,
      });
      return Object.keys(source.panes).length === 1
        ? [nextTarget, ...removeTab(source)]
        : [nextTarget, replaceTab(withoutPane(source, pane.id))];
    }
    case "tabMovePaneToNewTab": {
      const source = tabOf(command.sourceTabId);
      const workspace = workspaceOf(command.workspaceId);
      const pane = required(source.panes[command.paneId], `Pane ${command.paneId}`);
      const tab: Tab = {
        id: command.tabId,
        workspaceId: workspace.id,
        name: command.name,
        revision: 0,
        layout: { type: "leaf", paneId: pane.id },
        panes: { [pane.id]: pane },
      };
      const sourceEmpty = Object.keys(source.panes).length === 1;
      const tabIds = workspace.tabIds.flatMap((id) =>
        id !== source.id ? [id] : sourceEmpty ? [tab.id] : [id, tab.id],
      );
      return [
        replaceTab(tab),
        sourceEmpty ? deleteTab(source) : replaceTab(withoutPane(source, pane.id)),
        withTabs(workspace, tabIds),
      ];
    }
    case "tabMoveToWorkspace": {
      const tab = tabOf(command.tabId);
      const source = workspaceOf(command.workspaceId);
      const target = workspaceOf(command.targetWorkspaceId);
      const left = source.tabIds.filter((id) => id !== tab.id);
      return [
        replaceTab({ ...tab, workspaceId: target.id, revision: tab.revision + 1 }),
        withTabs(target, moved([...target.tabIds, tab.id], tab.id, command.position)),
        ...(left.length
          ? [withTabs(source, left)]
          : [
              {
                aggregate: { type: "workspace", id: source.id },
                operation: "delete",
                revision: source.revision + 1,
              } satisfies AggregateChange,
              replaceIndex(
                state,
                state.workspaceIndex.workspaceIds.filter((id) => id !== source.id),
              ),
            ]),
      ];
    }
    case "tabMoveToNewWorkspace": {
      const tab = tabOf(command.tabId);
      const source = workspaceOf(command.workspaceId);
      const workspace: Workspace = {
        id: command.newWorkspaceId,
        daemonId: source.daemonId,
        name: command.name,
        revision: 0,
        tabIds: [tab.id],
      };
      return [
        replaceTab({ ...tab, workspaceId: workspace.id, revision: tab.revision + 1 }),
        withTabs(
          source,
          source.tabIds.filter((id) => id !== tab.id),
        ),
        replaceWorkspace(workspace),
        replaceIndex(state, [...state.workspaceIndex.workspaceIds, workspace.id]),
      ];
    }
    case "closedItemRestore":
      return restore(state, command.closedItemId);
    default:
      // Opening files, new Agents, forks and subagents need the Host that runs them.
      throw new NeedsHost();
  }
}

/** Puts back what a close took away, in the place it had where that still exists. */
function restore(state: Projection, closedItemId: string): AggregateChange[] {
  const item = closed.get(closedItemId);
  if (!item) throw new NeedsHost();
  const changes = reopened(state, item);
  closed.delete(closedItemId);
  return changes;
}

function reopened(state: Projection, item: ClosedItem): AggregateChange[] {
  const reopen = (tab: Tab) => replaceTab({ ...tab, revision: tab.revision + 2 });
  if (item.kind === "workspace") {
    const ids = [...state.workspaceIndex.workspaceIds];
    ids.splice(item.position, 0, item.workspace.id);
    return [
      replaceWorkspace({ ...item.workspace, revision: item.workspace.revision + 2 }),
      ...item.tabs.map(reopen),
      replaceIndex(state, ids),
    ];
  }
  const current = state.tabs[item.tab.id];
  if (item.kind === "pane" && current) {
    // The Tab lives on, wherever it moved: the Pane returns beside the Tab's last Pane.
    const restored = Object.values(item.tab.panes).find((pane) => !current.panes[pane.id]);
    const last = (layout: LayoutNode): string =>
      layout.type === "leaf" ? layout.paneId : last(layout.second);
    if (!restored) return [];
    return [
      replaceTab({
        ...current,
        panes: { ...current.panes, [restored.id]: restored },
        layout: replaceLeaf(current.layout, last(current.layout), {
          type: "split",
          axis: "horizontal",
          ratio: 5000,
          first: { type: "leaf", paneId: last(current.layout) },
          second: { type: "leaf", paneId: restored.id },
        }),
        revision: current.revision + 1,
      }),
    ];
  }
  const workspace = state.workspaces[item.tab.workspaceId];
  if (!workspace) throw new NeedsHost();
  const tabIds = [...workspace.tabIds];
  tabIds.splice(item.kind === "tab" ? item.position : tabIds.length, 0, item.tab.id);
  return [
    reopen(item.tab),
    replaceWorkspace({ ...workspace, tabIds, revision: workspace.revision + 1 }),
  ];
}
