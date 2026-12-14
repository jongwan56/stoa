import { createContext, readContext, signal } from "@stoa/view";
import { text } from "@/i18n/text";
import type { Icon } from "@/ui/icon";
import { Bot, GitBranch, Globe, TerminalSquare } from "@/ui/icons";
import { paneNotificationsMuted, type SetPaneNotifications } from "../agent-notifications";
import {
  canSetOutcomeHandled,
  canSetOutcomeRead,
  type SetOutcomeHandled,
  type SetOutcomeRead,
} from "../agent-outcome";
import type { AgentPaneCommand } from "../agent-pane-commands";
import { waitsOnBackground } from "../agent-status";
import { type AppShortcutAction, shortcutNames } from "../app-shortcuts";
import { hasProviderIcon, providerIcon } from "../components/provider-icon";
import type { HostAgent } from "../generated/v3-http-api.schema";
import type { Tab, Workspace } from "../generated/v3-server-message.schema";
import type { Projection } from "../model";
import { paneKindNames } from "../pane-kind";
import { paneFallback, tabFallback } from "../pane-titles";
import { workspaceFallbackTitle } from "../workspace-creation";

import { paneTools } from "./pane-tools";
import type { TabDropTarget } from "./tab-moves";

export type WorkspaceItem =
  | { kind: "workspace"; workspace: Workspace }
  | { kind: "tab"; tab: Tab }
  | { kind: "pane"; tab: Tab; paneId: string };
export type PaneCreateTarget = "terminal" | "git" | "browser" | `agent:${string}`;

type CommandGroup = "identity" | "create" | "details" | "close" | "kind" | "agent";

export interface ItemCommand {
  id: string;
  label: string;
  icon?: Icon;
  description?: string;
  movesFocus?: boolean;
  shortcut?: AppShortcutAction;
  group: CommandGroup;
  run: () => void | Promise<void>;
  enabled: boolean;
  children?: ItemCommand[];
}

export interface ItemCommandContext {
  projection: Projection;
  compact: boolean;
  coarsePointer: boolean;
  horizontal?: boolean;
  nativeBrowser: boolean;
  fileManager: string | null;
  runTool: (paneId: string, action: AgentPaneCommand) => void;
  agents: readonly HostAgent[] | undefined;
  labels: ReadonlyMap<string, string>;
  details: { cwd: string | null; sessionId: string | null } | undefined;
  share: (paneId: string) => void;
  edit: (id: string, fallback: string) => void;
  titleFor: (id: string, fallback: string) => string;
  busy: (scope: string) => boolean;
  closing: (item: WorkspaceItem) => boolean;
  close: (item: WorkspaceItem) => void;
  createTab: (workspace: Workspace, sourceTabId?: string) => void;
  reopen: () => void;
  moveTab: (workspace: Workspace, tabId: string, position: number) => void | Promise<void>;
  moveTabToWorkspace: (
    workspace: Workspace,
    tabId: string,
    target: TabDropTarget,
  ) => void | Promise<void>;
  createPane: (
    tab: Tab,
    paneId: string,
    axis: "horizontal" | "vertical",
    target?: PaneCreateTarget,
  ) => void;
  setHandled: SetOutcomeHandled;
  setRead: SetOutcomeRead;
  setNotifications: SetPaneNotifications;
}

export const ItemCommandsContext = createContext<
  (item: WorkspaceItem, horizontal: boolean) => ItemCommandContext
>(() => {
  throw new Error("Missing item command context");
}, "item-commands");

export function commandContext() {
  return readContext(ItemCommandsContext);
}

export function itemWorkspace(item: WorkspaceItem, projection: Projection): Workspace {
  if (item.kind === "workspace") return item.workspace;
  const workspace = projection.workspaces[item.tab.workspaceId];
  if (!workspace) throw new Error(`Missing workspace ${item.tab.workspaceId}`);
  return workspace;
}

export function itemIdentity(
  item: WorkspaceItem,
  labels: ReadonlyMap<string, string>,
  titleFor: ItemCommandContext["titleFor"],
): [id: string, fallback: string] {
  if (item.kind === "workspace")
    return [item.workspace.id, workspaceFallbackTitle(item.workspace.name)];
  if (item.kind === "tab") return [item.tab.id, tabFallback(item.tab, titleFor, labels)];
  const pane = item.tab.panes[item.paneId];
  if (!pane) throw new Error(`Missing Pane ${item.paneId}`);
  return [pane.id, paneFallback(pane, labels)];
}

function command(
  id: string,
  label: string,
  group: CommandGroup,
  run: ItemCommand["run"],
  options: Partial<
    Pick<ItemCommand, "icon" | "description" | "movesFocus" | "shortcut" | "enabled" | "children">
  > = {},
): ItemCommand {
  return { id, label, group, run, enabled: true, ...options };
}

function branch(
  id: string,
  label: string,
  group: CommandGroup,
  children: ItemCommand[],
  enabled = true,
): ItemCommand {
  return command(id, label, group, () => {}, { children, enabled });
}

const RECENT_AGENT_KEY = "stoa.pane.recent-agent";
const recentAgentChanged = signal(0);
let recentAgentInMemory: string | null = null;

function storedAgent() {
  try {
    return window.localStorage.getItem(RECENT_AGENT_KEY);
  } catch {
    return recentAgentInMemory;
  }
}

function rememberAgent(agent: string) {
  recentAgentInMemory = agent;
  try {
    window.localStorage.setItem(RECENT_AGENT_KEY, agent);
  } catch {
    // Storage can be unavailable in hardened or embedded browsing contexts.
  }
  recentAgentChanged.update((version) => version + 1);
}

export function agentToStart<T extends { id: string }>(
  agents: readonly T[],
  recent: string | null = storedAgent(),
): T | undefined {
  return agents.find((agent) => agent.id === recent) ?? agents[0];
}

/** Open menus follow the agent most recently chosen by any new-Pane entry point. */
export function recentAgentChoice() {
  recentAgentChanged();
  return storedAgent();
}

export function newPaneCommands(
  {
    agents,
    nativeBrowser,
    coarsePointer,
  }: Pick<ItemCommandContext, "agents" | "nativeBrowser" | "coarsePointer">,
  recentId: string | null,
  select: (target: PaneCreateTarget) => void,
): ItemCommand[] {
  const recent = agentToStart(agents ?? [], recentId);
  const others = agents?.filter((agent) => agent !== recent) ?? [];
  const agent = (item: HostAgent, label: string) =>
    command(
      `agent:${item.id}`,
      label,
      "agent",
      () => {
        rememberAgent(item.id);
        select(`agent:${item.id}`);
      },
      { icon: hasProviderIcon(item.id) ? () => providerIcon({ provider: item.id }) : Bot },
    );
  return [
    command("terminal", paneKindNames.terminal, "kind", () => select("terminal"), {
      icon: TerminalSquare,
    }),
    command("git", "Git", "kind", () => select("git"), { icon: GitBranch }),
    ...(nativeBrowser
      ? [
          command("browser", text("workspaces.commands.browser"), "kind", () => select("browser"), {
            icon: Globe,
          }),
        ]
      : []),
    recent
      ? agent(recent, `${paneKindNames.agent} · ${recent.label}`)
      : command(
          "no-agent",
          agents ? text("workspaces.commands.noAgents") : text("workspaces.commands.loadingAgents"),
          "agent",
          () => {},
          { enabled: false, icon: Bot },
        ),
    ...(coarsePointer
      ? others.map((item) => agent(item, `${paneKindNames.agent} · ${item.label}`))
      : others.length
        ? [
            branch(
              "other-agents",
              text("workspaces.commands.otherAgents"),
              "agent",
              others.map((item) => agent(item, item.label)),
            ),
          ]
        : []),
  ];
}

/** The ordered commands for an item. Orientation changes move labels only. */
export function itemCommands(
  item: WorkspaceItem,
  context: ItemCommandContext,
  recent: string | null,
): ItemCommand[] {
  const { projection, compact } = context;
  const [id, fallback] = itemIdentity(item, context.labels, context.titleFor);
  const workspace = itemWorkspace(item, projection);
  const rename = command(
    "rename",
    text("general.action.rename"),
    "identity",
    () => context.edit(id, fallback),
    {
      movesFocus: true,
    },
  );
  const chord = (action: AppShortcutAction) => (compact ? undefined : action);
  const newTab = command(
    "new-tab",
    shortcutNames.newTab,
    "create",
    () => context.createTab(workspace),
    {
      shortcut: chord("newTab"),
      enabled: !context.busy(`workspace:${workspace.id}`),
    },
  );
  const close = (label: string, shortcut?: AppShortcutAction) =>
    command("close", label, "close", () => context.close(item), {
      shortcut,
      movesFocus: true,
      enabled: !context.closing(item),
    });
  const readOutcome = (panes: string[]): ItemCommand[] => {
    if (!panes.length) return [];
    const unread = panes.filter((paneId) => !projection.agentStatuses[paneId]?.read);
    if (unread.length) {
      return [
        command("read", text("general.action.markRead"), "details", () => {
          for (const paneId of unread) context.setRead(paneId, true);
        }),
      ];
    }
    return [
      command("read", text("general.action.markUnread"), "details", () => {
        for (const paneId of panes) context.setRead(paneId, false);
      }),
    ];
  };
  const outcome = (panes: string[]): ItemCommand[] => {
    if (!panes.length) return [];
    const handled = panes.every((paneId) => projection.agentStatuses[paneId]?.handled);
    return [
      command(
        "handled",
        handled ? text("general.action.markPending") : text("general.action.markHandled"),
        "details",
        () => {
          for (const paneId of panes) context.setHandled(paneId, !handled);
        },
      ),
    ];
  };
  if (item.kind === "workspace") {
    const outcomes = workspace.tabIds
      .flatMap((tabId) => Object.keys(projection.tabs[tabId]?.panes ?? {}))
      .filter((paneId) => canSetOutcomeRead(projection.agentStatuses[paneId]));
    const unread = outcomes.filter((paneId) => !projection.agentStatuses[paneId]?.read);
    const handleable = outcomes.filter(
      (paneId) =>
        canSetOutcomeHandled(projection.agentStatuses[paneId]) &&
        !waitsOnBackground(projection.agentStatuses[paneId]),
    );
    const pending = handleable.filter((paneId) => !projection.agentStatuses[paneId]?.handled);
    const handled = handleable.filter((paneId) => projection.agentStatuses[paneId]?.handled);
    return [
      rename,
      newTab,
      ...(unread.length ? readOutcome(unread) : []),
      ...outcome(pending.length ? pending : handled),
      close(text("workspaces.commands.closeWorkspace")),
    ];
  }
  const panes = Object.values(item.tab.panes);
  const pane =
    item.kind === "pane" ? item.tab.panes[item.paneId] : panes.length === 1 ? panes[0] : undefined;
  const status = pane && projection.agentStatuses[pane.id];
  const attention = [
    ...readOutcome(pane && canSetOutcomeRead(status) ? [pane.id] : []),
    ...outcome(pane && canSetOutcomeHandled(status) && !waitsOnBackground(status) ? [pane.id] : []),
  ];
  if (pane?.content.type === "rootAgent") {
    const muted = paneNotificationsMuted(status);
    attention.push(
      command(
        "notifications",
        muted ? text("panes.notifications.turnOn") : text("panes.notifications.turnOff"),
        "details",
        () => context.setNotifications(pane.id, muted ? "all" : "questions"),
      ),
    );
  }
  if (item.kind === "tab") {
    const index = workspace.tabIds.indexOf(id);
    const moving = context.busy(`workspace:${workspace.id}`);
    const destinations = projection.workspaceIndex.workspaceIds.flatMap((workspaceId) => {
      const other = projection.workspaces[workspaceId];
      return other && other.id !== workspace.id && other.daemonId === workspace.daemonId
        ? [other]
        : [];
    });
    return [
      rename,
      { ...newTab, run: () => context.createTab(workspace, id) },
      command("reopen", text("workspaces.commands.reopenClosed"), "create", context.reopen, {
        shortcut: chord("reopenClosed"),
      }),
      command(
        "move-before",
        context.horizontal
          ? text("workspaces.commands.moveLeft")
          : text("workspaces.commands.moveUp"),
        "create",
        () => context.moveTab(workspace, id, index - 1),
        { enabled: index > 0 },
      ),
      command(
        "move-after",
        context.horizontal
          ? text("workspaces.commands.moveRight")
          : text("workspaces.commands.moveDown"),
        "create",
        () => context.moveTab(workspace, id, index + 1),
        { enabled: index < workspace.tabIds.length - 1 },
      ),
      branch(
        "move-to-workspace",
        text("workspaces.commands.moveToWorkspace"),
        "create",
        [
          ...destinations.map((other) =>
            command(
              `move-to-${other.id}`,
              context.titleFor(other.id, workspaceFallbackTitle(other.name)),
              "kind",
              () =>
                context.moveTabToWorkspace(workspace, id, {
                  kind: "workspace",
                  workspaceId: other.id,
                  position: other.tabIds.length,
                  before: null,
                }),
              { enabled: !moving },
            ),
          ),
          command(
            "move-to-new-workspace",
            shortcutNames.newWorkspace,
            "create",
            () => context.moveTabToWorkspace(workspace, id, { kind: "new" }),
            { enabled: !moving && workspace.tabIds.length > 1 },
          ),
        ],
        !moving && (destinations.length > 0 || workspace.tabIds.length > 1),
      ),
      ...attention,
      close(
        panes.length > 1
          ? text("workspaces.commands.closeTabPanes", { count: panes.length })
          : text("workspaces.commands.closeTab"),
      ),
    ];
  }
  const paneId = item.paneId;
  const root = pane?.content.type === "rootAgent";
  const agent = root || pane?.content.type === "subagentProjection";
  const cwd = context.details?.cwd;
  const sessionId = context.details?.sessionId;
  const enabled = !context.busy(`tab:${item.tab.id}`);
  return [
    rename,
    ...paneTools(pane, context.fileManager).map(({ action, label, icon, description }) =>
      command(`tool-${action}`, label, "identity", () => context.runTool(paneId, action), {
        icon,
        description,
        movesFocus: true,
      }),
    ),
    ...(compact
      ? []
      : (["horizontal", "vertical"] as const).map((axis) => {
          const shortcut = axis === "horizontal" ? "splitHorizontal" : "splitVertical";
          return command(
            shortcut,
            shortcutNames[shortcut],
            "create",
            () => context.createPane(item.tab, paneId, axis),
            { enabled, shortcut },
          );
        })),
    branch(
      "new-pane",
      text("workspaces.commands.newPaneBeside"),
      "create",
      newPaneCommands(context, recent, (target) =>
        context.createPane(item.tab, paneId, "horizontal", target),
      ),
      enabled,
    ),
    ...(root
      ? [
          command(
            "share",
            text("workspaces.commands.share"),
            "details",
            () => context.share(paneId),
            { movesFocus: true },
          ),
        ]
      : []),
    ...(agent && cwd
      ? [
          command("copy-cwd", text("workspaces.commands.copyCwd"), "details", () => {
            void navigator.clipboard?.writeText(cwd);
          }),
        ]
      : []),
    ...(root && sessionId
      ? [
          command("copy-session", text("workspaces.commands.copySessionId"), "details", () => {
            void navigator.clipboard?.writeText(sessionId);
          }),
        ]
      : []),
    ...attention,
    close(shortcutNames.closePane, chord("closePane")),
  ];
}
