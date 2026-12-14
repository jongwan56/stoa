import type { Projection } from "./model";
import { paneIdsInLayout } from "./pane-layout";
import { tabTitle } from "./pane-titles";
import { workspaceFallbackTitle } from "./workspace-creation";

export interface FocusTarget {
  workspaceId?: string;
  tabId?: string;
  paneId?: string;
}

export interface ResolvedFocusTarget {
  workspaceId: string;
  tabId: string;
  paneId: string;
}

/** Names a Pane by its Workspace and Tab, as navigation shows them. */
export function paneLocation(
  projection: Projection,
  paneId: string,
  // The rail's titles: a manual or AI title, else the stored name.
  titleFor: (id: string, fallback: string) => string = (_id, fallback) => fallback,
  labels: ReadonlyMap<string, string> = new Map(),
): string | null {
  const target = resolveFocusTarget(projection, { paneId });
  const workspace = target && projection.workspaces[target.workspaceId];
  const tab = target && projection.tabs[target.tabId];
  return workspace && tab
    ? `${titleFor(workspace.id, workspaceFallbackTitle(workspace.name))} › ${tabTitle(tab, titleFor, labels)}`
    : null;
}

export function resolveFocusTarget(
  projection: Projection,
  target: FocusTarget,
): ResolvedFocusTarget | null {
  const paneId = target.paneId;
  const tab = target.tabId
    ? projection.tabs[target.tabId]
    : paneId
      ? Object.values(projection.tabs).find((candidate) => candidate.panes[paneId])
      : target.workspaceId
        ? projection.tabs[projection.workspaces[target.workspaceId]?.tabIds[0] ?? ""]
        : undefined;
  if (!tab) return null;

  const workspace = target.workspaceId
    ? projection.workspaces[target.workspaceId]
    : Object.values(projection.workspaces).find((candidate) => candidate.tabIds.includes(tab.id));
  if (!workspace?.tabIds.includes(tab.id)) return null;

  const paneIds = paneIdsInLayout(tab.layout);
  const resolvedPaneId = paneId ?? paneIds[0];
  if (!resolvedPaneId || !paneIds.includes(resolvedPaneId) || !tab.panes[resolvedPaneId])
    return null;

  return { workspaceId: workspace.id, tabId: tab.id, paneId: resolvedPaneId };
}

/** Every Pane in the order navigation lists them: Workspace, then Tab, then layout. */
export function navigationPaneOrder(
  projection: Projection,
  workspaceIds: readonly string[] = projection.workspaceIndex.workspaceIds,
) {
  return workspaceIds.flatMap((workspaceId) =>
    (projection.workspaces[workspaceId]?.tabIds ?? []).flatMap((tabId) => {
      const tab = projection.tabs[tabId];
      return tab ? paneIdsInLayout(tab.layout).filter((paneId) => tab.panes[paneId]) : [];
    }),
  );
}
