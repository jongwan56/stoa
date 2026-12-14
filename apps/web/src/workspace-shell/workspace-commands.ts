import { text } from "@/i18n/text";
import type { MutationCommand } from "../generated/v3-mutation.schema";
import { rememberClosedHost } from "../host-operations";
import type { Projection } from "../model";
import { itemWorkspace, type WorkspaceItem } from "./item-commands";
import type { Mutate } from "./workspace-mutations";

export type CloseCommand = Extract<
  MutationCommand,
  {
    type: "workspaceDelete" | "tabDelete" | "tabClosePane";
  }
>;

export function closeMutation(item: WorkspaceItem): CloseCommand {
  if (item.kind === "workspace")
    return { type: "workspaceDelete", workspaceId: item.workspace.id } as const;
  if (item.kind === "tab") return { type: "tabDelete", tabId: item.tab.id } as const;
  return { type: "tabClosePane", tabId: item.tab.id, paneId: item.paneId } as const;
}

/** Ends only the selected Pane and its subagent views, or all Panes in the selected container. */
export function closingPanes(command: CloseCommand, projection: Projection) {
  if (command.type === "workspaceDelete")
    return (
      projection.workspaces[command.workspaceId]?.tabIds.flatMap((tabId) =>
        Object.values(projection.tabs[tabId]?.panes ?? {}),
      ) ?? []
    );
  const tab = projection.tabs[command.tabId];
  if (!tab) return [];
  if (command.type === "tabDelete") return Object.values(tab.panes);
  return Object.values(tab.panes).filter(
    ({ id, content }) =>
      id === command.paneId ||
      (content.type === "subagentProjection" && content.parentPaneId === command.paneId),
  );
}

export function runningWorkToClose(command: CloseCommand, projection: Projection) {
  const tab = command.type === "workspaceDelete" ? undefined : projection.tabs[command.tabId];
  const workspaceId = command.type === "workspaceDelete" ? command.workspaceId : tab?.workspaceId;
  const daemonId = workspaceId ? projection.workspaces[workspaceId]?.daemonId : undefined;
  const commands = daemonId ? projection.terminalCommands[daemonId] : undefined;
  return closingPanes(command, projection).flatMap((pane) => {
    const executable = pane.content.type === "terminal" ? commands?.[pane.id] : undefined;
    if (executable)
      return [
        {
          paneId: pane.id,
          label: text("workspaces.close.terminalRunning", { command: executable }),
        },
      ];
    if (pane.content.type === "rootAgent" && projection.agentStatuses[pane.id]?.state === "running")
      return [{ paneId: pane.id, label: text("workspaces.close.agentWorking") }];
    return [];
  });
}

export function currentCloseItem(
  command: CloseCommand,
  projection: Projection,
): WorkspaceItem | undefined {
  if (command.type === "workspaceDelete") {
    const workspace = projection.workspaces[command.workspaceId];
    return workspace ? { kind: "workspace", workspace } : undefined;
  }
  const tab = projection.tabs[command.tabId];
  if (!tab) return;
  if (command.type === "tabDelete") return { kind: "tab", tab };
  if (tab.panes[command.paneId]) return { kind: "pane", tab, paneId: command.paneId };
}

/** The archive key is the delivery ID of the applied close, including after a conflict retry. */
export async function closeWorkspaceItem(
  mutate: Mutate,
  projection: Projection,
  item: WorkspaceItem,
  onClosed: (closedItemId: string) => void,
  validate: (state: Projection) => void,
) {
  const revision =
    item.kind === "workspace"
      ? ([
          {
            aggregate: { type: "workspace", id: item.workspace.id },
            expectedRevision: item.workspace.revision,
          },
          {
            aggregate: { type: "workspaceIndex" },
            expectedRevision: projection.workspaceIndex.revision,
          },
          ...item.workspace.tabIds.map((id) => {
            const tab = projection.tabs[id];
            if (!tab) throw new Error(text("workspaces.close.workChanged"));
            return { aggregate: { type: "tab" as const, id }, expectedRevision: tab.revision };
          }),
        ] as const)
      : ([
          { aggregate: { type: "tab", id: item.tab.id }, expectedRevision: item.tab.revision },
        ] as const);
  const daemonId = itemWorkspace(item, projection).daemonId;
  await mutate(
    closeMutation(item),
    [...revision],
    true,
    (id) => {
      rememberClosedHost(id, daemonId);
      onClosed(id);
    },
    validate,
  );
}
