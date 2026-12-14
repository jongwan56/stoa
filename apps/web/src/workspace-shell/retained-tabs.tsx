import { type Accessor, type Child, effect, onCleanup, signal, untrack } from "@stoa/view";
import type { Projection } from "../model";
import { TabRetentionContext } from "../ui/app-context";
import { SurfaceActivity } from "../ui/surface";

// Keep the active Tab and one recent Tab for quick back-and-forth navigation. The other
// surfaces reattach to their Host when opened again instead of retaining their DOM trees.
export const MAX_RETAINED_TABS = 2;
export const INACTIVE_TAB_IDLE_MS = 30_000;

export function retainRecentTab(
  retained: readonly string[],
  active: string,
  existing: ReadonlySet<string>,
) {
  return [active, ...retained.filter((id) => id !== active && existing.has(id))].slice(
    0,
    MAX_RETAINED_TABS,
  );
}

/** Reports the busy Panes of one Tab to the surfaces inside it. */
export function TabRetentionProvider(props: {
  tabId: string;
  onPaneBusyChange: (tabId: string, paneId: string, busy: boolean) => void;
  children: Child;
}): Child {
  return (
    <TabRetentionContext.Provider
      value={(paneId, busy) => props.onPaneBusyChange(props.tabId, paneId, busy)}
    >
      {props.children}
    </TabRetentionContext.Provider>
  );
}

// The parent applies a global LRU bound. Visibility preserves viewport geometry;
// inert also excludes hidden controls from keyboard navigation and the accessibility tree.
export function RetainedTab(props: {
  active: Accessor<boolean>;
  children: Child;
  id?: string;
  labelledBy?: Accessor<string | undefined>;
}): Child {
  return (
    <SurfaceActivity.Provider value={props.active}>
      <div
        class="retained-tab pointer-events-auto absolute inset-0 flex min-h-0 min-w-0 aria-hidden:pointer-events-none aria-hidden:invisible"
        id={props.id}
        role="tabpanel"
        aria-labelledby={() => props.labelledBy?.()}
        aria-hidden={() => String(!props.active())}
        inert={() => !props.active()}
      >
        {props.children}
      </div>
    </SurfaceActivity.Provider>
  );
}

/** Which Tabs stay mounted: the active one and the most recent other Tab until INACTIVE_TAB_IDLE_MS
 * after a switch, plus any Tab whose Panes report work in flight. While `paused`, during a Pane
 * drag, the idle release waits. */
export function retainedTabs(
  projection: Accessor<Projection | null>,
  activeTabId: Accessor<string | null>,
  paused: Accessor<boolean>,
) {
  const retainedTabIds = signal<string[]>([]);
  const busyTabIds = signal<ReadonlySet<string>>(new Set());
  const busyPanesByTab = new Map<string, Set<string>>();
  const reportPaneBusy = (tabId: string, paneId: string, busy: boolean) => {
    let panes = busyPanesByTab.get(tabId);
    if (busy) {
      if (!panes) {
        panes = new Set();
        busyPanesByTab.set(tabId, panes);
      }
      if (panes.has(paneId)) return;
      panes.add(paneId);
      if (panes.size === 1) busyTabIds.update((current) => new Set([...current, tabId]));
    } else {
      if (!panes?.delete(paneId)) return;
      if (panes.size === 0) {
        busyPanesByTab.delete(tabId);
        busyTabIds.update((current) => {
          const next = new Set(current);
          next.delete(tabId);
          return next;
        });
      }
    }
  };
  effect(() => {
    const current = projection();
    const active = activeTabId();
    if (!current || !active || !current.tabs[active]) return;
    untrack(() =>
      retainedTabIds.update((retained) => {
        const next = retainRecentTab(retained, active, new Set(Object.keys(current.tabs)));
        return next.length === retained.length && next.every((id, index) => id === retained[index])
          ? retained
          : next;
      }),
    );
  });
  effect(() => {
    const active = activeTabId();
    if (!active || paused()) return;
    const timer = window.setTimeout(() => {
      retainedTabIds.update((retained) =>
        retained.length === 1 && retained[0] === active ? retained : [active],
      );
    }, INACTIVE_TAB_IDLE_MS);
    onCleanup(() => window.clearTimeout(timer));
  });
  return {
    retainedTabIds: retainedTabIds as Accessor<string[]>,
    busyTabIds: busyTabIds as Accessor<ReadonlySet<string>>,
    reportPaneBusy,
  };
}
