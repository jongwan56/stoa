import { type Accessor, onCleanup, signal } from "@stoa/view";
import type { FocusTarget } from "../focus-target";
import type { Workspace } from "../generated/v3-server-message.schema";
import { uuidV7 } from "../ids";
import type { Projection } from "../model";
import { paneKindLabel } from "../pane-kind";
import type { PaneDropIntent } from "./pane-dnd";
import type { Mutate } from "./workspace-mutations";

export const PANE_TAB_HOVER_DELAY_MS = 700;

/** A Pane being dragged by its header: the Tab it left, the Tab it hovers in the strip and the
 * Pane half or new-Tab space it would drop on. */
export interface PaneDrag {
  sourceTabId: string;
  paneId: string;
  hoverTabId: string | null;
  target: PaneDropIntent | null;
  newTabTarget: boolean;
}

/** What a Pane drag reads, when it moves and drops, to switch Tabs and to move the Pane. */
interface PaneDragContext {
  activeTabId: () => string | null;
  workspace: () => Workspace | null | undefined;
  currentProjection: () => Projection | null;
  labels: () => ReadonlyMap<string, string>;
  requestFocus: (target: FocusTarget) => void;
  mutate: Mutate;
}

/** Dragging a Pane to another Tab of its Workspace: hovering a Tab for PANE_TAB_HOVER_DELAY_MS
 * opens it, and dropping on one of its Panes or on blank header space moves the Pane there. The
 * canvas moves Panes within one Tab itself. */
export function paneDragAcrossTabs(setActiveTabId: (tabId: string) => void) {
  const paneDrag = signal<PaneDrag | null>(null);
  const setPaneDrag = (
    change: PaneDrag | null | ((current: PaneDrag | null) => PaneDrag | null),
  ) => (typeof change === "function" ? paneDrag.update(change) : paneDrag.set(change));
  const paneTabHover: { current: { tabId: string; timer: number } | null } = { current: null };
  onCleanup(() => {
    if (paneTabHover.current) window.clearTimeout(paneTabHover.current.timer);
  });

  function clearPaneTabHover() {
    if (paneTabHover.current) window.clearTimeout(paneTabHover.current.timer);
    paneTabHover.current = null;
  }

  function startPaneDrag(sourceTabId: string, paneId: string) {
    clearPaneTabHover();
    setPaneDrag({ sourceTabId, paneId, hoverTabId: null, target: null, newTabTarget: false });
  }

  /** The canvas's move and drop callbacks, reading the current Tabs, projection and commands. */
  function paneDragCallbacks(context: PaneDragContext) {
    const { requestFocus, mutate } = context;
    function updatePaneDrag(
      sourceTabId: string,
      paneId: string,
      point: { x: number; y: number } | null,
      target: PaneDropIntent | null,
    ) {
      const activeTabId = context.activeTabId();
      const workspace = context.workspace();
      const hit = point ? document.elementFromPoint(point.x, point.y) : null;
      const hoverTabId = hit?.closest<HTMLElement>("[data-pane-tab-id]")?.dataset.paneTabId ?? null;
      const eligibleHoverTabId =
        hoverTabId && hoverTabId !== activeTabId && workspace?.tabIds.includes(hoverTabId)
          ? hoverTabId
          : null;
      if (eligibleHoverTabId && paneTabHover.current?.tabId !== eligibleHoverTabId) {
        clearPaneTabHover();
        const timer = window.setTimeout(() => {
          setActiveTabId(eligibleHoverTabId);
          clearPaneTabHover();
          setPaneDrag((current) =>
            current ? { ...current, hoverTabId: null, target: null } : current,
          );
        }, PANE_TAB_HOVER_DELAY_MS);
        paneTabHover.current = { tabId: eligibleHoverTabId, timer };
      } else if (!eligibleHoverTabId) {
        clearPaneTabHover();
      }
      const newTabTarget = Boolean(hit?.closest("[data-pane-new-tab-drop-zone]"));
      setPaneDrag((current) => {
        const next = {
          sourceTabId,
          paneId,
          hoverTabId: eligibleHoverTabId,
          target,
          newTabTarget,
        };
        return current &&
          current.sourceTabId === next.sourceTabId &&
          current.paneId === next.paneId &&
          current.hoverTabId === next.hoverTabId &&
          current.target?.targetPaneId === next.target?.targetPaneId &&
          current.target?.placement === next.target?.placement &&
          current.newTabTarget === next.newTabTarget
          ? current
          : next;
      });
    }

    function finishPaneDrag(
      sourceTabId: string,
      paneId: string,
      point: { x: number; y: number } | null,
      intent: PaneDropIntent | null,
    ) {
      clearPaneTabHover();
      setPaneDrag(null);
      const currentProjection = context.currentProjection();
      const workspace = context.workspace();
      const labels = context.labels();
      if (!currentProjection) return false;
      const source = currentProjection.tabs[sourceTabId];
      if (!source || source.workspaceId !== workspace?.id) return false;
      const movedPane = source.panes[paneId];
      if (!movedPane) return false;
      const hit = point ? document.elementFromPoint(point.x, point.y) : null;
      if (hit?.closest("[data-pane-new-tab-drop-zone]")) {
        const tabId = uuidV7();
        requestFocus({ workspaceId: workspace.id, tabId, paneId });
        void mutate(
          {
            type: "tabMovePaneToNewTab",
            workspaceId: workspace.id,
            sourceTabId,
            tabId,
            paneId,
            name:
              Object.keys(source.panes).length === 1
                ? source.name
                : paneKindLabel(movedPane, labels),
          },
          [
            {
              aggregate: { type: "workspace", id: workspace.id },
              expectedRevision: workspace.revision,
            },
            { aggregate: { type: "tab", id: source.id }, expectedRevision: source.revision },
          ],
        );
        return true;
      }
      if (!intent) return false;
      const target = Object.values(currentProjection.tabs).find(
        (candidate) => candidate.panes[intent.targetPaneId],
      );
      if (!target || target.id === source.id || target.workspaceId !== workspace.id) return false;
      requestFocus({ workspaceId: workspace.id, tabId: target.id, paneId });
      void mutate(
        {
          type: "tabMovePane",
          workspaceId: workspace.id,
          sourceTabId,
          targetTabId: target.id,
          paneId,
          targetPaneId: intent.targetPaneId,
          axis:
            intent.placement === "left" || intent.placement === "right" ? "horizontal" : "vertical",
          before: intent.placement === "left" || intent.placement === "top",
        },
        [
          {
            aggregate: { type: "workspace", id: workspace.id },
            expectedRevision: workspace.revision,
          },
          { aggregate: { type: "tab", id: source.id }, expectedRevision: source.revision },
          { aggregate: { type: "tab", id: target.id }, expectedRevision: target.revision },
        ],
      );
      return true;
    }

    return { updatePaneDrag, finishPaneDrag };
  }

  function cancelPaneDrag() {
    clearPaneTabHover();
    setPaneDrag(null);
  }
  return {
    paneDrag: paneDrag as Accessor<PaneDrag | null>,
    startPaneDrag,
    paneDragCallbacks,
    cancelPaneDrag,
  };
}
