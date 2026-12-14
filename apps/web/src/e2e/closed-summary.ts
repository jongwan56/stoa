import type {
  ClosedItemSummary,
  ClosedPaneSummary,
  IdentityView,
} from "../generated/v3-http-api.schema";
import type { MutationCommand } from "../generated/v3-mutation.schema";
import type { Pane, Tab } from "../generated/v3-server-message.schema";
import type { Projection } from "../model";
import { newAgentDraftProvider, paneIconKind, paneKindLabel, tabFallbackTitle } from "../pane-kind";
import { workspaceFallbackTitle } from "../workspace-creation";
import { text } from "../i18n/text";

export type ClosingCommand = Extract<
  MutationCommand,
  { type: "workspaceDelete" | "tabDelete" | "tabClosePane" | "tabReplaceRootAgentWithDraft" }
>;

function title(identity: IdentityView | undefined, fallback: string) {
  return (
    identity?.manualTitle ||
    (identity?.nativeTitleNamed ? identity.nativeTitle : null) ||
    (identity?.description ? identity.title : null) ||
    identity?.nativeTitle ||
    identity?.title ||
    fallback
  );
}

function describe(pane: Pane): ClosedPaneSummary {
  const kind = paneIconKind(pane);
  const provider =
    pane.content.type === "rootAgent" || pane.content.type === "subagentProjection"
      ? pane.content.provider
      : newAgentDraftProvider(pane);
  return { kind, provider: provider || null };
}

export function closedSummary(
  state: Projection,
  command: ClosingCommand,
  identityList: readonly IdentityView[],
  directories: Readonly<Record<string, string>> = {},
): ClosedItemSummary {
  const identities = new Map(identityList.map((entry) => [entry.id, entry]));
  const tab = command.type === "workspaceDelete" ? null : state.tabs[command.tabId];
  const workspace =
    state.workspaces[
      command.type === "workspaceDelete" ? command.workspaceId : (tab?.workspaceId ?? "")
    ];
  if (!workspace) throw new Error(text("keys.workspaceMissing"));
  const daemonId = workspace.daemonId;
  const workspaceName = title(identities.get(workspace.id), workspaceFallbackTitle(workspace.name));
  const tabs: Tab[] = tab
    ? [tab]
    : workspace.tabIds.flatMap((id) => (state.tabs[id] ? [state.tabs[id]] : []));
  const kind =
    command.type === "workspaceDelete"
      ? "workspace"
      : command.type === "tabDelete"
        ? "tab"
        : "pane";
  const panes = tabs.flatMap((entry) => Object.values(entry.panes));
  const lead =
    command.type === "tabClosePane" || command.type === "tabReplaceRootAgentWithDraft"
      ? panes.find((pane) => pane.id === command.paneId)
      : kind === "tab" && panes.length === 1
        ? panes[0]
        : undefined;
  const selected =
    command.type === "tabClosePane" || command.type === "tabReplaceRootAgentWithDraft"
      ? panes.filter(
          (pane) =>
            pane.id === command.paneId ||
            (pane.content.type === "subagentProjection" &&
              pane.content.parentPaneId === command.paneId),
        )
      : panes;
  const paneTitle = (pane: Pane) => title(identities.get(pane.id), paneKindLabel(pane, new Map()));
  const tabTitle = (item: Tab) => title(identities.get(item.id), tabFallbackTitle(item.name));
  const tabName = tab ? tabTitle(tab) : null;
  const subject = kind === "workspace" ? workspace.id : kind === "tab" ? tab?.id : lead?.id;
  const selectedIds = new Set(selected.map((pane) => pane.id));
  const represented = tabs.filter((entry) =>
    Object.keys(entry.panes).some((id) => selectedIds.has(id)),
  );
  const parts = [];
  if (kind === "workspace") {
    for (const entry of represented)
      parts.push({
        name: tabTitle(entry),
        description: identities.get(entry.id)?.description,
      });
  }
  for (const pane of selected) {
    if (kind === "tab" || lead?.id !== pane.id) {
      parts.push({ name: paneTitle(pane), description: identities.get(pane.id)?.description });
    }
  }
  const paths = new Set<string>();
  for (const pane of selected) {
    if (pane.content.type === "git") paths.add(pane.content.path);
    if (pane.content.type === "work") {
      const target = pane.content.target as { path?: string } | null;
      const path = target?.path;
      paths.add(
        path
          ? /^(?:[/\\]|[A-Za-z]:)/.test(path)
            ? path
            : `${pane.content.cwd.replace(/\/$/, "")}/${path}`
          : pane.content.cwd,
      );
    }
    const directory = directories[pane.id] ?? state.terminalDirectories[daemonId]?.[pane.id];
    if (directory) paths.add(directory);
  }
  return {
    id: "",
    daemonId,
    kind,
    workspaceName,
    name:
      kind === "workspace"
        ? workspaceName
        : kind === "pane" && lead
          ? paneTitle(lead)
          : (tabName ?? workspaceName),
    hostName: state.daemons[daemonId]?.name ?? null,
    tabName: kind === "pane" ? tabName : null,
    tabCount: represented.length,
    paneCount: selected.length,
    pane: lead ? describe(lead) : null,
    description: subject ? identities.get(subject)?.description : null,
    parts,
    paths: [...paths],
    closedAt: "",
  };
}

export function closingPaneIds(state: Projection, command: ClosingCommand): string[] {
  if (command.type === "tabClosePane" || command.type === "tabReplaceRootAgentWithDraft") {
    return Object.values(state.tabs[command.tabId]?.panes ?? {})
      .filter(
        (pane) =>
          pane.id === command.paneId ||
          (pane.content.type === "subagentProjection" &&
            pane.content.parentPaneId === command.paneId),
      )
      .map((pane) => pane.id);
  }
  if (command.type === "tabDelete") return Object.keys(state.tabs[command.tabId]?.panes ?? {});
  return Object.values(state.tabs)
    .filter((tab) => tab.workspaceId === command.workspaceId)
    .flatMap((tab) => Object.keys(tab.panes));
}
