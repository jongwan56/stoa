import { text } from "@/i18n/text";
import type { Tab } from "../generated/v3-server-message.schema";
import { paneKindLabel } from "../pane-kind";
import { type PaneDropPlacement, paneDropPlacement } from "../pane-layout";

/** What a screen reader tells about picking up a Pane by its header. */
export const PANE_DRAG_INSTRUCTIONS = text("panes.drag.instructions");

export interface PaneDropIntent {
  targetPaneId: string;
  placement: PaneDropPlacement;
}

const DIRECTIONS: Record<string, { x: number; y: number }> = {
  ArrowLeft: { x: -1, y: 0 },
  ArrowRight: { x: 1, y: 0 },
  ArrowUp: { x: 0, y: -1 },
  ArrowDown: { x: 0, y: 1 },
};

/**
 * The Pane a keyboard drag moves on to from `originId` in the arrow key's direction: the nearest
 * one along that direction, preferring those in line with the origin. Null when none lies there.
 */
export function paneInDirection(
  code: string,
  originId: string,
  rects: ReadonlyMap<string, DOMRect>,
): string | null {
  const direction = DIRECTIONS[code];
  const origin = rects.get(originId);
  if (!direction || !origin) return null;
  const originCenter = { x: origin.left + origin.width / 2, y: origin.top + origin.height / 2 };
  const candidates = [...rects.entries()]
    .filter(([id]) => id !== originId)
    .map(([id, rect]) => {
      const center = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      const delta = { x: center.x - originCenter.x, y: center.y - originCenter.y };
      const primary = direction.x === 0 ? delta.y * direction.y : delta.x * direction.x;
      const cross = direction.x === 0 ? Math.abs(delta.x) : Math.abs(delta.y);
      return { id, primary, score: primary + cross * 2 };
    })
    .filter((candidate) => candidate.primary > 1)
    .sort((first, second) => first.score - second.score);
  return candidates[0]?.id ?? null;
}

export function paneDropIntentAtPoint(sourcePaneId: string, point: { x: number; y: number }) {
  const target = document
    .elementFromPoint(point.x, point.y)
    ?.closest<HTMLElement>("[data-pane-id]");
  const targetPaneId = target?.dataset.paneId;
  if (!targetPaneId || targetPaneId === sourcePaneId) return null;
  return {
    targetPaneId,
    placement: paneDropPlacement(target.getBoundingClientRect(), point),
  } satisfies PaneDropIntent;
}

export function keyboardDropIntent(sourcePaneId: string, targetPaneId: string) {
  if (sourcePaneId === targetPaneId) return null;
  const panes = [...document.querySelectorAll<HTMLElement>("[data-pane-id]")];
  const source = panes.find((pane) => pane.dataset.paneId === sourcePaneId);
  const target = panes.find((pane) => pane.dataset.paneId === targetPaneId);
  if (!source || !target) return null;
  const sourceRect = source.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  const sourceCenter = {
    x: sourceRect.left + sourceRect.width / 2,
    y: sourceRect.top + sourceRect.height / 2,
  };
  const targetCenter = {
    x: targetRect.left + targetRect.width / 2,
    y: targetRect.top + targetRect.height / 2,
  };
  return {
    targetPaneId,
    placement: paneDropPlacement(targetRect, {
      x: targetCenter.x + targetCenter.x - sourceCenter.x,
      y: targetCenter.y + targetCenter.y - sourceCenter.y,
    }),
  } satisfies PaneDropIntent;
}

export function paneAccessibleName(
  paneId: string,
  paneOrder: string[],
  tab: Tab,
  labels: ReadonlyMap<string, string>,
) {
  const pane = tab.panes[paneId];
  const position = paneOrder.indexOf(paneId) + 1;
  return pane
    ? text("panes.accessibleName", { position, kind: paneKindLabel(pane, labels) })
    : "Pane";
}
