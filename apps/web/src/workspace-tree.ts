import {
  type AgentStatusMap,
  quietOutcome,
  type VisibleAgentPaneStatus,
  visibleAgentPaneStatus,
} from "./agent-status";
import type { AgentNotificationMode } from "./generated/v3-http-api.schema";
import type { Pane, Tab, Workspace } from "./generated/v3-server-message.schema";
import { type PaneKind, paneKind } from "./pane-kind";
import { paneIdsInLayout } from "./pane-layout";

/** The foreground command each Terminal Pane is running, by Pane ID. */
export type TerminalCommands = Readonly<Record<string, string>>;

export interface WorkspaceTreePane {
  pane: Pane;
  kind: PaneKind;
  /** The Pane's place in its Tab, from 1, which a filtered tree keeps. */
  position: number;
  /** Agent turn state worth showing; idle and unavailable Agents stay quiet. */
  agent: VisibleAgentPaneStatus | null;
  /** Notification delivery mode of a Root Agent Pane (present even while idle). */
  notifications?: AgentNotificationMode;
  /** The command a Terminal is running in its foreground. */
  command: string | null;
}

export interface WorkspaceTreeTab {
  tab: Tab;
  panes: WorkspaceTreePane[];
}

export interface WorkspaceTreeSummary {
  panes: number;
  agents: VisibleAgentPaneStatus[];
  commands: number;
}

function treePane(
  pane: Pane,
  position: number,
  statuses: AgentStatusMap,
  commands: TerminalCommands,
): WorkspaceTreePane {
  const kind = paneKind(pane);
  return {
    pane,
    kind,
    position,
    agent:
      kind === "agent" || kind === "subagent"
        ? visibleAgentPaneStatus(pane.id, statuses[pane.id])
        : null,
    notifications:
      pane.content.type === "rootAgent" ? (statuses[pane.id]?.notifications ?? "all") : undefined,
    command: kind === "terminal" ? (commands[pane.id] ?? null) : null,
  };
}

/** Every Pane of a Tab in reading order: the layout first, then anything the layout misses. */
export function tabTreePanes(
  tab: Tab,
  statuses: AgentStatusMap,
  commands: TerminalCommands = {},
): WorkspaceTreePane[] {
  const ordered = paneIdsInLayout(tab.layout).filter((id) => tab.panes[id]);
  const placed = new Set(ordered);
  const ids = [...ordered, ...Object.keys(tab.panes).filter((id) => !placed.has(id))];
  return ids.flatMap((id, index) => {
    const pane = tab.panes[id];
    return pane ? [treePane(pane, index + 1, statuses, commands)] : [];
  });
}

export function workspaceTree(
  workspace: Workspace,
  tabs: Record<string, Tab>,
  statuses: AgentStatusMap,
  commands: TerminalCommands = {},
): WorkspaceTreeTab[] {
  return workspace.tabIds.flatMap((tabId) => {
    const tab = tabs[tabId];
    return tab ? [{ tab, panes: tabTreePanes(tab, statuses, commands) }] : [];
  });
}

/** The part of a tree whose Panes `keep` accepts, in the Tabs that still have one. */
export function filterWorkspaceTree(
  tree: readonly WorkspaceTreeTab[],
  keep: (paneId: string) => boolean,
): WorkspaceTreeTab[] {
  return tree.flatMap((item) => {
    const panes = item.panes.filter((pane) => keep(pane.pane.id));
    return panes.length > 0 ? [{ ...item, panes }] : [];
  });
}

/** What a Workspace row announces about its tree: Panes, Agent states and running commands. */
export function workspaceTreeSummary(tree: readonly WorkspaceTreeTab[]): WorkspaceTreeSummary {
  const panes = tree.flatMap((item) => item.panes);
  return {
    panes: panes.length,
    agents: panes.flatMap((item) => (item.agent && !quietOutcome(item.agent) ? [item.agent] : [])),
    commands: panes.filter((item) => item.command).length,
  };
}
