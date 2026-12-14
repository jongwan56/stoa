import type { PaneSelection } from "./pane-selection";

export const NAVIGATION_STORAGE_KEY = "stoa.navigation.v1";

export interface PersistedNavigationState {
  activeDaemonId: string | null;
  activeWorkspaceId: string | null;
  lastWorkspaceByDaemon: Record<string, string>;
  lastTabByWorkspace: Record<string, string>;
  paneSelection: Record<string, PaneSelection>;
}

const EMPTY_NAVIGATION: PersistedNavigationState = {
  activeDaemonId: null,
  activeWorkspaceId: null,
  lastWorkspaceByDaemon: {},
  lastTabByWorkspace: {},
  paneSelection: {},
};

function stringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

function paneSelectionRecord(value: unknown): Record<string, PaneSelection> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).flatMap(([tabId, selection]) => {
      if (!selection || typeof selection !== "object" || Array.isArray(selection)) return [];
      const item = selection as Partial<PaneSelection>;
      if (item.paneId !== null && typeof item.paneId !== "string") return [];
      if (!Array.isArray(item.order) || !item.order.every((id) => typeof id === "string"))
        return [];
      return [[tabId, { paneId: item.paneId ?? null, order: item.order }]];
    }),
  );
}

export function loadNavigationState(): PersistedNavigationState {
  let session: string | null = null;
  try {
    session = window.sessionStorage.getItem(NAVIGATION_STORAGE_KEY);
  } catch {
    // A hardened browser may still allow reading localStorage.
  }
  try {
    const value: unknown = JSON.parse(
      session ?? window.localStorage.getItem(NAVIGATION_STORAGE_KEY) ?? "null",
    );
    if (!value || typeof value !== "object" || Array.isArray(value)) return EMPTY_NAVIGATION;
    const item = value as Record<string, unknown>;
    if (item.version !== 1) return EMPTY_NAVIGATION;
    return {
      activeDaemonId: typeof item.activeDaemonId === "string" ? item.activeDaemonId : null,
      activeWorkspaceId: typeof item.activeWorkspaceId === "string" ? item.activeWorkspaceId : null,
      lastWorkspaceByDaemon: stringRecord(item.lastWorkspaceByDaemon),
      lastTabByWorkspace: stringRecord(item.lastTabByWorkspace),
      paneSelection: paneSelectionRecord(item.paneSelection),
    };
  } catch {
    return EMPTY_NAVIGATION;
  }
}

export function saveNavigationState(state: PersistedNavigationState) {
  const value = JSON.stringify({ version: 1, ...state });
  try {
    // An open window keeps its own selection. New windows can start from the last saved one.
    if (window.sessionStorage.getItem(NAVIGATION_STORAGE_KEY) === value) return;
    window.sessionStorage.setItem(NAVIGATION_STORAGE_KEY, value);
  } catch {
    // Fall back to the browser-wide selection.
  }
  try {
    window.localStorage.setItem(NAVIGATION_STORAGE_KEY, value);
  } catch {
    // Storage can be unavailable in hardened or embedded browsing contexts.
  }
}
