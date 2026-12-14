import { type Accessor, computed, effect, signal, untrack } from "@stoa/view";
import type { Projection } from "./model";

export type NavigationLocation =
  | { workspaceId: string; tabId: string | null }
  | { daemonId: string; workspaceId: null; tabId: null };

/** A destination shown by a workspace history arrow. */
export type HistoryDestination = NavigationLocation | "settings";

export interface NavigationHistory {
  entries: NavigationLocation[];
  index: number;
}

export const EMPTY_HISTORY: NavigationHistory = { entries: [], index: -1 };
const HISTORY_LIMIT = 100;

function sameLocation(a: NavigationLocation | undefined, b: NavigationLocation) {
  if (a?.workspaceId === null && b.workspaceId === null) return a.daemonId === b.daemonId;
  return a?.workspaceId === b.workspaceId && a.tabId === b.tabId;
}

export function validLocation(projection: Projection, location: NavigationLocation) {
  if (location.workspaceId === null)
    return (
      Boolean(projection.daemons[location.daemonId]) &&
      !Object.values(projection.workspaces).some(
        (workspace) => workspace.daemonId === location.daemonId,
      )
    );
  const workspace = projection.workspaces[location.workspaceId];
  return Boolean(
    workspace &&
      (location.tabId === null
        ? workspace.tabIds.length === 0
        : workspace.tabIds.includes(location.tabId) && projection.tabs[location.tabId]),
  );
}

export function pruneHistory(
  history: NavigationHistory,
  projection: Projection,
): NavigationHistory {
  const entries: NavigationLocation[] = [];
  let index = -1;
  for (const [position, entry] of history.entries.entries()) {
    if (!validLocation(projection, entry)) continue;
    if (!sameLocation(entries.at(-1), entry)) entries.push(entry);
    if (position <= history.index) index = entries.length - 1;
  }
  return entries.length === history.entries.length && index === history.index
    ? history
    : { entries, index };
}

export function visitLocation(history: NavigationHistory, location: NavigationLocation) {
  if (sameLocation(history.entries[history.index], location)) return history;
  const entries = [...history.entries.slice(0, history.index + 1), location].slice(-HISTORY_LIMIT);
  return { entries, index: entries.length - 1 };
}

/** Back and forward through this window's visited locations. */
export interface NavigationHistoryControl {
  back: Accessor<NavigationLocation | undefined>;
  forward: Accessor<NavigationLocation | undefined>;
  go: (direction: -1 | 1) => void;
}

// Window-local history deliberately has no Pane identity or focus state.
export function navigationHistory({
  projection,
  daemonId,
  workspaceId,
  tabId,
  paused,
  onNavigate,
}: {
  projection: Accessor<Projection | null>;
  daemonId: Accessor<string | null>;
  workspaceId: Accessor<string | null>;
  tabId: Accessor<string | null>;
  paused: Accessor<boolean>;
  onNavigate: (location: NavigationLocation) => void;
}): NavigationHistoryControl {
  const history = signal(EMPTY_HISTORY);
  effect(() => {
    const current = projection();
    if (!current || paused()) return;
    const host = daemonId();
    const workspace = workspaceId();
    const location: NavigationLocation | null =
      workspace !== null
        ? { workspaceId: workspace, tabId: tabId() }
        : host
          ? { daemonId: host, workspaceId: null, tabId: null }
          : null;
    untrack(() =>
      history.update((entries) => {
        const pruned = pruneHistory(entries, current);
        return location && validLocation(current, location)
          ? visitLocation(pruned, location)
          : pruned;
      }),
    );
  });
  const available = computed(() => {
    const current = projection();
    return current ? pruneHistory(history(), current) : EMPTY_HISTORY;
  });
  return {
    back: () => (paused() ? undefined : available().entries[available().index - 1]),
    forward: () => (paused() ? undefined : available().entries[available().index + 1]),
    go(direction) {
      const current = untrack(projection);
      if (!current || untrack(paused)) return;
      const pruned = pruneHistory(history.peek(), current);
      const index = pruned.index + direction;
      const location = pruned.entries[index];
      if (!location) return;
      history.set({ ...pruned, index });
      onNavigate(location);
    },
  };
}
