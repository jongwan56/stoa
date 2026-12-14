import type { FocusTarget, ResolvedFocusTarget } from "./focus-target";
import type { Projection } from "./model";

interface Visit extends ResolvedFocusTarget {
  daemonId: string;
  tabIds: string[];
  workspaceIds: string[];
}

function adjacent(ids: string[], id: string, survives: (id: string) => boolean) {
  const index = ids.indexOf(id);
  return ids.slice(index + 1).find(survives) ?? ids.slice(0, index).findLast(survives);
}

/** Actual Pane visits in this window, independent of the Back/Forward cursor. */
export function closeNavigation() {
  let visits: ResolvedFocusTarget[] = [];
  let tabs: string[] = [];
  let workspaces: string[] = [];
  let last: Visit | undefined;

  function afterRemoval(
    current: Projection,
    daemonId: string,
    workspaceId: string | null,
    tabId: string | null,
    compact: boolean,
  ): FocusTarget | undefined {
    const before = last;
    if (
      !before ||
      before.daemonId !== daemonId ||
      before.workspaceId !== workspaceId ||
      before.tabId !== tabId ||
      current.tabs[before.tabId]?.panes[before.paneId] ||
      Object.values(current.tabs).some((item) => item.panes[before.paneId])
    )
      return;
    const workspace = current.workspaces[before.workspaceId];
    const tab = current.tabs[before.tabId];
    if (compact || tab) {
      const recent = visits.find(
        (visit) =>
          (compact || visit.tabId === before.tabId) &&
          current.tabs[visit.tabId]?.panes[visit.paneId] &&
          current.tabs[visit.tabId]?.workspaceId === visit.workspaceId &&
          current.workspaces[visit.workspaceId]?.daemonId === daemonId,
      );
      // Pane selection already resolves a missing leaf by layout order.
      if (recent || tab) return recent;
    }

    if (workspace) {
      const survives = (id: string) => workspace.tabIds.includes(id);
      const next =
        (!compact && tabs.find(survives)) || adjacent(before.tabIds, before.tabId, survives);
      if (next) return { tabId: next };
    } else {
      const survives = (id: string) => current.workspaces[id]?.daemonId === daemonId;
      const next =
        (!compact && workspaces.find(survives)) ||
        adjacent(before.workspaceIds, before.workspaceId, survives);
      if (next) return { workspaceId: next };
    }
  }

  function record(
    current: Projection,
    workspaceId: string | null,
    tabId: string | null,
    paneId: string | null,
  ) {
    const workspace = workspaceId && current.workspaces[workspaceId];
    const tab = tabId && current.tabs[tabId];
    if (!workspace || !tab || !paneId || !tab.panes[paneId]) {
      last = undefined;
      return;
    }
    const visit = { workspaceId: workspace.id, tabId: tab.id, paneId };
    last = {
      ...visit,
      daemonId: workspace.daemonId,
      tabIds: workspace.tabIds,
      workspaceIds: current.workspaceIndex.workspaceIds,
    };
    const latest = visits[0];
    if (latest?.paneId === paneId && latest.tabId === tab.id && latest.workspaceId === workspace.id)
      return;
    // A background Pane may disappear while its Tab and Workspace remain recent.
    if (tabs[0] !== tab.id)
      tabs = [tab.id, ...tabs.filter((id) => id !== tab.id && current.tabs[id])];
    if (workspaces[0] !== workspace.id)
      workspaces = [
        workspace.id,
        ...workspaces.filter((id) => id !== workspace.id && current.workspaces[id]),
      ];
    visits = [
      visit,
      ...visits.filter(
        (item) => item.paneId !== paneId && current.tabs[item.tabId]?.panes[item.paneId],
      ),
    ];
  }
  return { afterRemoval, record };
}
