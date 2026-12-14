import { type Accessor, computed, signal, untrack } from "@stoa/view";
import type { Tab } from "./generated/v3-server-message.schema";
import { paneIdsInLayout } from "./pane-layout";

export interface PaneSelection {
  paneId: string | null;
  order: string[];
}

export function reconcilePaneSelection(
  previous: PaneSelection | undefined,
  order: string[],
): PaneSelection {
  if (previous?.paneId && order.includes(previous.paneId))
    return { paneId: previous.paneId, order };
  const index = previous?.paneId ? previous.order.indexOf(previous.paneId) : -1;
  const neighbors =
    index >= 0 && previous
      ? [...previous.order.slice(index + 1), ...previous.order.slice(0, index).reverse()]
      : [];
  return { paneId: neighbors.find((id) => order.includes(id)) ?? order[0] ?? null, order };
}

const EMPTY_TABS: Record<string, Tab> = {};

/**
 * The Pane selected in each Tab, reconciled whenever the Tabs change so a remote deletion never
 * leaves a compact stage empty. Only this window owns the selection; the shared layout order is
 * used for fallback, never written.
 */
export function paneSelection(
  tabs: Accessor<Record<string, Tab> | undefined>,
  initial: Record<string, PaneSelection> = {},
  stillExists: (tabId: string) => boolean = () => false,
) {
  let base = initial;
  let seenTabs: Record<string, Tab> = EMPTY_TABS;
  const choices = signal(0);
  const selected = computed(() => {
    const current = tabs() ?? EMPTY_TABS;
    choices();
    if (current !== seenTabs) {
      const previous = base;
      base = Object.fromEntries([
        ...Object.entries(previous).filter(([id]) => !current[id] && stillExists(id)),
        ...Object.values(current).map((tab) => [
          tab.id,
          reconcilePaneSelection(previous[tab.id], paneIdsInLayout(tab.layout)),
        ]),
      ]);
      seenTabs = current;
    }
    return Object.fromEntries(Object.entries(base).filter(([id]) => Boolean(current[id])));
  });
  function selectPane(paneId: string) {
    untrack(selected);
    const tab = Object.values(seenTabs).find((item) => item.panes[paneId]);
    if (!tab || base[tab.id]?.paneId === paneId) return;
    base = { ...base, [tab.id]: { paneId, order: paneIdsInLayout(tab.layout) } };
    choices.update((count) => count + 1);
  }
  return { selected, selectPane };
}
