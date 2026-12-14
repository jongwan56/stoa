/**
 * Moving Tabs between the Workspaces of a Host: where a dragged Tab would land in the Workspace
 * tree, the drag the tree marks while it lasts, and the moves sent but not yet in the projection,
 * which the Tab lists already show in their new place.
 */
import { signal } from "@stoa/view";
import type { Point, SortableTransfer } from "../components/sortable-list";
import type { Workspace } from "../generated/v3-server-message.schema";

/** Where a Tab lands: at `position` among another Workspace's Tabs, before the listed Tab
 * `before` (null after the last one listed), or as the first Tab of a new Workspace. */
export type TabDropTarget =
  | { kind: "workspace"; workspaceId: string; position: number; before: string | null }
  | { kind: "new" };

export interface TabDrag {
  tabId: string;
  workspaceId: string;
  target: TabDropTarget | null;
}

/** A Workspace tree that takes Tab drops. */
export interface TabDropSurface {
  /** Holds the Workspace rows as its children marked `data-sortable-id`; in each, the rows of a
   * `data-tab-drop-list` are its listed Tabs, and a `data-tab-drop-new` row starts a Workspace. */
  element: HTMLElement;
  /** A Workspace's Tab IDs as Tab lists show them. */
  tabIds(workspaceId: string): readonly string[] | undefined;
}

const dragging = signal<TabDrag | null>(null);
const surfaces = new Set<TabDropSurface>();

/** The Tab drag in progress, with the target under the pointer. */
export function tabDrag() {
  return dragging();
}

export function registerTabDropSurface(surface: TabDropSurface) {
  surfaces.add(surface);
  return () => {
    surfaces.delete(surface);
  };
}

/** A drag that can carry a Tab of `workspaceId` out of its list to a Workspace tree. */
export function tabTransfer(
  workspaceId: () => string,
  drop: (tabId: string, target: TabDropTarget) => void | Promise<void>,
): SortableTransfer<TabDropTarget> {
  return {
    target: (tabId, point) => tabDropTarget(point, { tabId, workspaceId: workspaceId() }),
    track: (drag) =>
      dragging.set(drag && { tabId: drag.id, workspaceId: workspaceId(), target: drag.target }),
    drop,
    landing: (tabId, target) => {
      if (target.kind === "new") return null;
      for (const { element } of surfaces) {
        const row = workspaceRows(element)
          .find((node) => node.dataset.sortableId === target.workspaceId)
          ?.querySelector(`[data-tab-drop-list] > [data-sortable-id="${CSS.escape(tabId)}"]`);
        if (row) return row;
      }
      return null;
    },
    scrollers: () =>
      [...surfaces].flatMap(({ element }) => {
        const container = element.isConnected ? scrollContainer(element) : null;
        return container ? [container] : [];
      }),
  };
}

/** The Workspace rows of a tree, without one folding away. */
function workspaceRows(element: HTMLElement) {
  return [...element.children].filter(
    (child): child is HTMLElement =>
      child instanceof HTMLElement &&
      child.dataset.sortableId !== undefined &&
      child.dataset.leaving === undefined,
  );
}

/** The nearest ancestor of `element` that scrolls it. */
function scrollContainer(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (/(auto|scroll|overlay)/.test(`${style.overflow}${style.overflowX}${style.overflowY}`))
      return node;
  }
  return null;
}

/** The part of `element` its scrolling container shows, or null when it is not shown. */
function shownBox(element: HTMLElement): DOMRect | null {
  const box = (scrollContainer(element) ?? element).getBoundingClientRect();
  return box.width > 0 && box.height > 0 ? box : null;
}

/**
 * The target under `point` for a dragged Tab: in the Workspace row nearest it, before the first
 * listed Tab whose middle lies below the point. The Tab's own Workspace is no target; its list
 * reorders it.
 */
export function tabDropTarget(
  point: Point,
  drag: { tabId: string; workspaceId: string },
): TabDropTarget | null {
  for (const surface of surfaces) {
    const box = surface.element.isConnected ? shownBox(surface.element) : null;
    if (
      !box ||
      point.x < box.left ||
      point.x > box.right ||
      point.y < box.top ||
      point.y > box.bottom
    )
      continue;
    const zone = surface.element.querySelector("[data-tab-drop-new]");
    if (zone && point.y >= zone.getBoundingClientRect().top) return { kind: "new" };
    let nearest: HTMLElement | null = null;
    let distance = Number.POSITIVE_INFINITY;
    for (const row of workspaceRows(surface.element)) {
      const rect = row.getBoundingClientRect();
      const away = Math.max(rect.top - point.y, point.y - rect.bottom, 0);
      if (away < distance) {
        distance = away;
        nearest = row;
      }
    }
    const workspaceId = nearest?.dataset.sortableId;
    if (!nearest || !workspaceId || workspaceId === drag.workspaceId) return null;
    const tabIds = surface.tabIds(workspaceId)?.filter((id) => id !== drag.tabId);
    if (!tabIds) return null;
    const listed = [
      ...nearest.querySelectorAll<HTMLElement>("[data-tab-drop-list] > [data-sortable-id]"),
    ];
    const before =
      listed.find((row) => {
        const rect = row.getBoundingClientRect();
        return point.y < rect.top + rect.height / 2;
      })?.dataset.sortableId ?? null;
    const last = listed.at(-1)?.dataset.sortableId;
    const position = before
      ? tabIds.indexOf(before)
      : last
        ? tabIds.indexOf(last) + 1
        : tabIds.length;
    return { kind: "workspace", workspaceId, position, before };
  }
  return null;
}

interface PendingTabMove {
  tabId: string;
  from: string;
  target: TabDropTarget;
}

const pending = signal<readonly PendingTabMove[]>([]);

/** Shows a Tab in its new place until `sent` settles: by then the projection has the move, or it
 * failed and the Tab stays where it was. */
export function showTabMove(move: PendingTabMove, sent: Promise<unknown>) {
  pending.update((moves) => [...moves, move]);
  void sent.finally(() => pending.update((moves) => moves.filter((entry) => entry !== move)));
}

/** A Workspace's Tab IDs with the moves still on their way applied. */
export function movedTabIds(workspace: Workspace): readonly string[] {
  const moves = pending();
  if (!moves.length) return workspace.tabIds;
  const ids = workspace.tabIds.filter(
    (id) => !moves.some((move) => move.tabId === id && move.from === workspace.id),
  );
  for (const { tabId, target } of moves) {
    if (target.kind === "workspace" && target.workspaceId === workspace.id && !ids.includes(tabId))
      ids.splice(Math.min(target.position, ids.length), 0, tabId);
  }
  return ids;
}
