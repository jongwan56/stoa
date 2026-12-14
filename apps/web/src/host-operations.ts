// Membership exposes the projection. Sending input to an individual Host also requires its key.
import type { MutationCommand } from "./generated/v3-mutation.schema";
import { text } from "./i18n/text";
import type { Projection } from "./model";

interface HostOperations {
  projection: () => Projection | null;
  require: (daemonId: string) => void | Promise<void>;
  ready: (daemonId: string) => boolean;
}

let operations: HostOperations | undefined;
const closedItems = new Map<string, string>();
const shares = new Map<string, string>();

export const hostKeyRequired = text("connection.errors.hostKeyRequired");

export function configureHostOperations(value: HostOperations) {
  operations = value;
  return () => {
    if (operations !== value) return;
    operations = undefined;
    closedItems.clear();
    shares.clear();
  };
}

export function hostReady(daemonId: string) {
  return operations?.ready(daemonId) ?? false;
}

const readyObservers = new Set<(daemonId: string) => void>();

/** Called each time a Host's keys are confirmed ready, so work that waited for them goes. */
export function onHostReady(observer: (daemonId: string) => void) {
  readyObservers.add(observer);
  return () => readyObservers.delete(observer);
}

export function hostBecameReady(daemonId: string) {
  for (const observer of [...readyObservers]) observer(daemonId);
}

export async function requireHost(daemonId: string | undefined) {
  if (!operations || !daemonId) throw new Error(hostKeyRequired);
  await operations.require(daemonId);
}

export function currentHostProjection() {
  return operations?.projection() ?? null;
}

export function grantedHostIds(): string[] {
  return Object.keys(operations?.projection()?.daemons ?? {});
}

export async function readableHosts(): Promise<string[]> {
  const ids = grantedHostIds();
  const results = await Promise.allSettled(ids.map((id) => requireHost(id)));
  return ids.filter((_, index) => results[index]?.status === "fulfilled");
}

export function hostOf(itemId: string, kind: "identity" | "pane"): string | undefined {
  const current = operations?.projection();
  if (!current) return undefined;
  if (kind === "identity") {
    const direct = current.daemons[itemId]?.id ?? current.workspaces[itemId]?.daemonId;
    if (direct) return direct;
    const tab = current.tabs[itemId];
    if (tab) return current.workspaces[tab.workspaceId]?.daemonId;
  }
  const tab = Object.values(current.tabs).find((tab) => tab.panes[itemId]);
  return tab && current.workspaces[tab.workspaceId]?.daemonId;
}

export function gitLocation(paneId: string): { daemonId: string; path: string } | undefined {
  const projection = operations?.projection();
  if (!projection) return undefined;
  const tab = Object.values(projection.tabs).find((entry) => paneId in entry.panes);
  const content = tab?.panes[paneId]?.content;
  const daemonId = tab && projection.workspaces[tab.workspaceId]?.daemonId;
  return daemonId && content?.type === "git" ? { daemonId, path: content.path } : undefined;
}

export function rememberClosedHost(id: string, daemonId: string) {
  closedItems.set(id, daemonId);
}

export function rememberShareHost(id: string, daemonId: string) {
  shares.set(id, daemonId);
}

export function hostOfShare(id: string) {
  return shares.get(id);
}

export function mutationHost(
  command: MutationCommand,
  current = operations?.projection(),
): string | undefined {
  const workspaceHost = (id: string) => current?.workspaces[id]?.daemonId;
  switch (command.type) {
    case "daemonOpenRootAgentPane":
    case "workspaceCreate":
      return command.daemonId;
    case "closedItemRestore":
      return closedItems.get(command.closedItemId);
    case "workspaceRename":
    case "workspaceReorder":
    case "workspaceDelete":
    case "tabCreate":
    case "tabReorder":
    case "tabMovePane":
    case "tabMovePaneToNewTab":
    case "tabMoveToWorkspace":
    case "tabMoveToNewWorkspace":
      return workspaceHost(command.workspaceId);
    default:
      return workspaceHost(current?.tabs[command.tabId]?.workspaceId ?? "");
  }
}
