import type { OpenedBootstrap } from "./e2e/stored-state";
import type { BootstrapSnapshot } from "./generated/v3-bootstrap.schema";
import type {
  HostAgentInventory,
  TerminalCommand,
  TerminalDirectory,
} from "./generated/v3-http-api.schema";
import type {
  AgentPaneStatus,
  AggregateChange,
  ChangeBatch,
  DaemonConnectionStatus,
  DaemonProjection,
  HostJobsSummary,
  Tab,
  Workspace,
} from "./generated/v3-server-message.schema";

export interface Projection {
  sequence: number;
  unopenedHosts?: readonly string[];
  workspaceIndex: BootstrapSnapshot["workspaceIndex"];
  daemons: Record<string, DaemonProjection>;
  workspaces: Record<string, Workspace>;
  tabs: Record<string, Tab>;
  agentStatuses: Record<string, AgentPaneStatus>;
  /** The foreground command of each running Terminal Pane, grouped by the Daemon reporting it. */
  terminalCommands: Record<string, Record<string, string>>;
  /** The working directory of each Terminal Pane, home as `~`, grouped by the Daemon reporting it. */
  terminalDirectories: Record<string, Record<string, string>>;
  /** The agents each Host last reported, by Daemon; a Host without a report is absent. */
  hostAgents: Record<string, HostAgentInventory>;
  /** Lightweight job summary each Host last reported, by Daemon; absent until it reports one. */
  hostJobs: Record<string, HostJobsSummary>;
  /** Whether the Server has a preview base origin configured (`STOA_BROWSER_BASE`). */
  hostPreviewEnabled: boolean;
  hostPreviewEmbedEnabled: boolean;
}

export function projectionFromSnapshot(snapshot: OpenedBootstrap): Projection {
  return {
    sequence: snapshot.sequence,
    ...(snapshot.unopenedHosts ? { unopenedHosts: snapshot.unopenedHosts } : {}),
    workspaceIndex: snapshot.workspaceIndex,
    daemons: Object.fromEntries(snapshot.daemons.map((daemon) => [daemon.id, daemon])),
    workspaces: Object.fromEntries(
      snapshot.workspaces.map((workspace) => [workspace.id, workspace]),
    ),
    tabs: Object.fromEntries(snapshot.tabs.map((tab) => [tab.id, tab])),
    agentStatuses: Object.fromEntries(
      (snapshot.agentStatuses ?? []).map((status) => [status.paneId, status]),
    ),
    terminalCommands: Object.fromEntries(
      (snapshot.terminalCommands ?? []).map((entry) => [
        entry.daemonId,
        commandMap(entry.commands),
      ]),
    ),
    terminalDirectories: Object.fromEntries(
      (snapshot.terminalDirectories ?? []).map((entry) => [
        entry.daemonId,
        directoryMap(entry.directories),
      ]),
    ),
    hostAgents: Object.fromEntries(
      (snapshot.hostAgents ?? []).map((entry) => [entry.daemonId, entry.inventory]),
    ),
    hostJobs: Object.fromEntries(
      (snapshot.hostJobs ?? []).map((entry) => [entry.daemonId, entry.summary]),
    ),
    hostPreviewEnabled: Boolean(snapshot.hostPreviewEnabled),
    hostPreviewEmbedEnabled: Boolean(snapshot.hostPreviewEmbedEnabled),
  };
}

/** A Host's report replaces the agents it reported before. */
export function replaceHostAgents(
  state: Projection,
  daemonId: string,
  inventory: HostAgentInventory,
): Projection {
  return { ...state, hostAgents: { ...state.hostAgents, [daemonId]: inventory } };
}

/** A Host's report replaces the job summary it reported before. */
export function replaceHostJobsSummary(
  state: Projection,
  daemonId: string,
  summary: HostJobsSummary,
): Projection {
  return { ...state, hostJobs: { ...state.hostJobs, [daemonId]: summary } };
}

function commandMap(commands: readonly TerminalCommand[]) {
  return Object.fromEntries(commands.map((entry) => [entry.paneId, entry.command]));
}

/** A Daemon's report replaces everything it said before; an empty report clears it. */
export function replaceTerminalCommands(
  state: Projection,
  daemonId: string,
  commands: readonly TerminalCommand[],
): Projection {
  const { [daemonId]: _previous, ...others } = state.terminalCommands;
  return {
    ...state,
    terminalCommands: commands.length ? { ...others, [daemonId]: commandMap(commands) } : others,
  };
}

/** Every reported Terminal command by Pane, across Daemons. */
export function terminalCommandsByPane(
  commands: Projection["terminalCommands"],
): Record<string, string> {
  return Object.assign({}, ...Object.values(commands));
}

function directoryMap(directories: readonly TerminalDirectory[]) {
  return Object.fromEntries(directories.map((entry) => [entry.paneId, entry.directory]));
}

/** Every reported Terminal directory by Pane, across Daemons. */
export function terminalDirectoriesByPane(
  directories: Projection["terminalDirectories"],
): Record<string, string> {
  return Object.assign({}, ...Object.values(directories));
}

/** Like its commands, a Daemon's directory report replaces everything it said before. */
export function replaceTerminalDirectories(
  state: Projection,
  daemonId: string,
  directories: readonly TerminalDirectory[],
): Projection {
  const { [daemonId]: _previous, ...others } = state.terminalDirectories;
  return {
    ...state,
    terminalDirectories: directories.length
      ? { ...others, [daemonId]: directoryMap(directories) }
      : others,
  };
}

function withBackgroundTasks(previous: AgentPaneStatus | undefined, status: AgentPaneStatus) {
  if (status.backgroundTasks !== undefined || previous?.backgroundTasks === undefined)
    return status;
  return { ...status, backgroundTasks: previous.backgroundTasks };
}

export function replaceAgentStatuses(
  state: Projection,
  statuses: readonly AgentPaneStatus[],
): Projection {
  return {
    ...state,
    agentStatuses: Object.fromEntries(
      statuses.map((status) => [
        status.paneId,
        withBackgroundTasks(state.agentStatuses[status.paneId], status),
      ]),
    ),
  };
}

export function updateAgentStatus(state: Projection, status: AgentPaneStatus): Projection {
  return {
    ...state,
    agentStatuses: {
      ...state.agentStatuses,
      [status.paneId]: withBackgroundTasks(state.agentStatuses[status.paneId], status),
    },
  };
}

export function applyBatch(state: Projection, batch: ChangeBatch): Projection {
  if (batch.sequence <= state.sequence) return state;
  if (batch.sequence !== state.sequence + 1) {
    throw new Error(`sequence gap: expected ${state.sequence + 1}, received ${batch.sequence}`);
  }
  let next = state;
  for (const change of batch.changes) next = applyChange(next, change);
  return { ...next, sequence: batch.sequence };
}

export function updateDaemonStatus(
  state: Projection,
  daemonId: string,
  status: DaemonConnectionStatus,
  lastSeenAt?: string | null,
  sleeping = false,
): Projection {
  const daemon = state.daemons[daemonId];
  if (!daemon) return state;
  return {
    ...state,
    daemons: {
      ...state.daemons,
      [daemonId]: { ...daemon, status, sleeping, lastSeenAt: lastSeenAt ?? daemon.lastSeenAt },
    },
  };
}

function applyChange(state: Projection, change: AggregateChange): Projection {
  if (change.operation === "delete") {
    switch (change.aggregate.type) {
      case "workspace": {
        const workspaces = { ...state.workspaces };
        delete workspaces[change.aggregate.id];
        return { ...state, workspaces };
      }
      case "tab": {
        const tabs = { ...state.tabs };
        delete tabs[change.aggregate.id];
        return { ...state, tabs };
      }
      case "daemon": {
        const daemons = { ...state.daemons };
        const hostJobs = { ...state.hostJobs };
        delete daemons[change.aggregate.id];
        delete hostJobs[change.aggregate.id];
        return { ...state, daemons, hostJobs };
      }
      case "workspaceIndex":
        return state;
    }
  }
  switch (change.value.type) {
    case "workspaceIndex":
      return { ...state, workspaceIndex: change.value.value };
    case "daemon": {
      const current = state.daemons[change.value.value.id];
      const value = current
        ? {
            ...change.value.value,
            status: current.status,
            sleeping: current.sleeping,
            lastSeenAt: current.lastSeenAt ?? change.value.value.lastSeenAt,
          }
        : change.value.value;
      return {
        ...state,
        daemons: { ...state.daemons, [value.id]: value },
      };
    }
    case "workspace":
      return {
        ...state,
        workspaces: { ...state.workspaces, [change.value.value.id]: change.value.value },
      };
    case "tab":
      return { ...state, tabs: { ...state.tabs, [change.value.value.id]: change.value.value } };
  }
}
