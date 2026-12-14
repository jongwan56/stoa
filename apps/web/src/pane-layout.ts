import type { LayoutNode } from "./generated/v3-mutation.schema";

export interface PaneLayoutRect {
  left: string;
  top: string;
  width: string;
  height: string;
}

export type PaneDropPlacement = "left" | "right" | "top" | "bottom";
export type PaneSplitPathSegment = "first" | "second";
export type PaneSplitPath = readonly PaneSplitPathSegment[];

export interface PaneSplitHandle extends PaneLayoutRect {
  axis: "horizontal" | "vertical";
  path: PaneSplitPath;
  ratio: number;
}

export interface PaneCanvasSize {
  width: number;
  height: number;
}

/** Split Panes are separate sheets this far apart, on the window tone (DESIGN.md). */
export const PANE_GAP_PIXELS = 8;
export const MIN_PANE_PIXELS = 160;
const MIN_SPLIT_RATIO = 1_000;
const MAX_SPLIT_RATIO = 9_000;
const EQUAL_SPLIT_RATIO = 5_000;
const EQUAL_SPLIT_SNAP_THRESHOLD = 200;

interface Edge {
  percent: number;
  pixels: number;
}

interface Bounds {
  left: Edge;
  top: Edge;
  right: Edge;
  bottom: Edge;
}

export function paneIdsInLayout(layout: LayoutNode): string[] {
  if (layout.type === "leaf") return [layout.paneId];
  return [...paneIdsInLayout(layout.first), ...paneIdsInLayout(layout.second)];
}

export function movePaneToTarget(
  layout: LayoutNode,
  sourcePaneId: string,
  targetPaneId: string,
  placement: PaneDropPlacement,
): LayoutNode {
  if (sourcePaneId === targetPaneId) return layout;
  const paneIds = new Set(paneIdsInLayout(layout));
  if (!paneIds.has(sourcePaneId) || !paneIds.has(targetPaneId)) return layout;
  const withoutSource = removeLeaf(layout, sourcePaneId);
  if (!withoutSource) return layout;

  const source = { type: "leaf", paneId: sourcePaneId } as const;
  const target = { type: "leaf", paneId: targetPaneId } as const;
  const sourceFirst = placement === "left" || placement === "top";
  const replacement: LayoutNode = {
    type: "split",
    axis: placement === "left" || placement === "right" ? "horizontal" : "vertical",
    ratio: 5000,
    first: sourceFirst ? source : target,
    second: sourceFirst ? target : source,
  };
  return replaceLeaf(withoutSource, targetPaneId, replacement) ?? layout;
}

export function paneLayoutRects(
  layout: LayoutNode,
  gapPixels = PANE_GAP_PIXELS,
): Record<string, PaneLayoutRect> {
  const rects: Record<string, PaneLayoutRect> = {};
  collectRects(
    layout,
    {
      left: { percent: 0, pixels: 0 },
      top: { percent: 0, pixels: 0 },
      right: { percent: 100, pixels: 0 },
      bottom: { percent: 100, pixels: 0 },
    },
    gapPixels,
    rects,
  );
  return rects;
}

export function paneSplitHandles(
  layout: LayoutNode,
  gapPixels = PANE_GAP_PIXELS,
): PaneSplitHandle[] {
  const handles: PaneSplitHandle[] = [];
  collectSplitHandles(
    layout,
    {
      left: { percent: 0, pixels: 0 },
      top: { percent: 0, pixels: 0 },
      right: { percent: 100, pixels: 0 },
      bottom: { percent: 100, pixels: 0 },
    },
    [],
    gapPixels,
    handles,
  );
  return handles;
}

export function resizePaneSplit(
  layout: LayoutNode,
  path: PaneSplitPath,
  ratio: number,
): LayoutNode {
  const nextRatio = clampRatio(ratio);
  return updateSplitAtPath(layout, path, (split) =>
    split.ratio === nextRatio ? split : { ...split, ratio: nextRatio },
  );
}

export function resizePaneSplitAtPoint(
  layout: LayoutNode,
  path: PaneSplitPath,
  canvas: PaneCanvasSize,
  point: { x: number; y: number },
  gapPixels = PANE_GAP_PIXELS,
  minPanePixels = MIN_PANE_PIXELS,
): LayoutNode {
  const target = splitAtPath(layout, path, canvas, gapPixels);
  if (!target) return layout;

  const { node, bounds } = target;
  const horizontal = node.axis === "horizontal";
  const start = horizontal ? bounds.left : bounds.top;
  const end = horizontal ? bounds.right : bounds.bottom;
  const extent = end - start;
  const available = extent - gapPixels;
  if (available <= 0) return layout;

  const firstMinimum = minimumPaneExtent(node.first, node.axis, gapPixels, minPanePixels);
  const secondMinimum = minimumPaneExtent(node.second, node.axis, gapPixels, minPanePixels);
  const lower = Math.min(0.45, Math.max(MIN_SPLIT_RATIO / 10_000, firstMinimum / available));
  const upper = Math.max(0.55, Math.min(MAX_SPLIT_RATIO / 10_000, 1 - secondMinimum / available));
  const position = horizontal ? point.x : point.y;
  const constrainedRatio = Math.round(
    Math.min(upper, Math.max(lower, (position - start) / extent)) * 10_000,
  );
  const ratio =
    Math.abs(constrainedRatio - EQUAL_SPLIT_RATIO) <= EQUAL_SPLIT_SNAP_THRESHOLD
      ? EQUAL_SPLIT_RATIO
      : constrainedRatio;
  return resizePaneSplit(layout, path, ratio);
}

export function paneDropPlacement(
  rect: { left: number; top: number; width: number; height: number },
  point: { x: number; y: number },
): PaneDropPlacement {
  const horizontal = (point.x - (rect.left + rect.width / 2)) / rect.width;
  const vertical = (point.y - (rect.top + rect.height / 2)) / rect.height;
  if (Math.abs(horizontal) >= Math.abs(vertical)) return horizontal < 0 ? "left" : "right";
  return vertical < 0 ? "top" : "bottom";
}

function removeLeaf(layout: LayoutNode, paneId: string): LayoutNode | null {
  if (layout.type === "leaf") return layout.paneId === paneId ? null : layout;
  const first = removeLeaf(layout.first, paneId);
  const second = removeLeaf(layout.second, paneId);
  if (!first) return second;
  if (!second) return first;
  return { ...layout, first, second };
}

function replaceLeaf(
  layout: LayoutNode,
  paneId: string,
  replacement: LayoutNode,
): LayoutNode | null {
  if (layout.type === "leaf") return layout.paneId === paneId ? replacement : null;
  const first = replaceLeaf(layout.first, paneId, replacement);
  if (first) return { ...layout, first };
  const second = replaceLeaf(layout.second, paneId, replacement);
  return second ? { ...layout, second } : null;
}

function collectRects(
  layout: LayoutNode,
  bounds: Bounds,
  gapPixels: number,
  rects: Record<string, PaneLayoutRect>,
) {
  if (layout.type === "leaf") {
    rects[layout.paneId] = {
      left: edgeValue(bounds.left),
      top: edgeValue(bounds.top),
      width: edgeValue(subtractEdges(bounds.right, bounds.left)),
      height: edgeValue(subtractEdges(bounds.bottom, bounds.top)),
    };
    return;
  }

  const ratio = layout.ratio / 10_000;
  if (layout.axis === "horizontal") {
    const split = interpolateEdge(bounds.left, bounds.right, ratio);
    const firstRight = { ...split, pixels: split.pixels - gapPixels * ratio };
    const secondLeft = { ...split, pixels: split.pixels + gapPixels * (1 - ratio) };
    collectRects(layout.first, { ...bounds, right: firstRight }, gapPixels, rects);
    collectRects(layout.second, { ...bounds, left: secondLeft }, gapPixels, rects);
    return;
  }

  const split = interpolateEdge(bounds.top, bounds.bottom, ratio);
  const firstBottom = { ...split, pixels: split.pixels - gapPixels * ratio };
  const secondTop = { ...split, pixels: split.pixels + gapPixels * (1 - ratio) };
  collectRects(layout.first, { ...bounds, bottom: firstBottom }, gapPixels, rects);
  collectRects(layout.second, { ...bounds, top: secondTop }, gapPixels, rects);
}

function collectSplitHandles(
  layout: LayoutNode,
  bounds: Bounds,
  path: PaneSplitPathSegment[],
  gapPixels: number,
  handles: PaneSplitHandle[],
) {
  if (layout.type === "leaf") return;

  const ratio = layout.ratio / 10_000;
  if (layout.axis === "horizontal") {
    const split = interpolateEdge(bounds.left, bounds.right, ratio);
    handles.push({
      axis: layout.axis,
      path,
      ratio: layout.ratio,
      left: edgeValue(split),
      top: edgeValue(bounds.top),
      width: "0px",
      height: edgeValue(subtractEdges(bounds.bottom, bounds.top)),
    });
    const firstRight = { ...split, pixels: split.pixels - gapPixels * ratio };
    const secondLeft = { ...split, pixels: split.pixels + gapPixels * (1 - ratio) };
    collectSplitHandles(
      layout.first,
      { ...bounds, right: firstRight },
      [...path, "first"],
      gapPixels,
      handles,
    );
    collectSplitHandles(
      layout.second,
      { ...bounds, left: secondLeft },
      [...path, "second"],
      gapPixels,
      handles,
    );
    return;
  }

  const split = interpolateEdge(bounds.top, bounds.bottom, ratio);
  handles.push({
    axis: layout.axis,
    path,
    ratio: layout.ratio,
    left: edgeValue(bounds.left),
    top: edgeValue(split),
    width: edgeValue(subtractEdges(bounds.right, bounds.left)),
    height: "0px",
  });
  const firstBottom = { ...split, pixels: split.pixels - gapPixels * ratio };
  const secondTop = { ...split, pixels: split.pixels + gapPixels * (1 - ratio) };
  collectSplitHandles(
    layout.first,
    { ...bounds, bottom: firstBottom },
    [...path, "first"],
    gapPixels,
    handles,
  );
  collectSplitHandles(
    layout.second,
    { ...bounds, top: secondTop },
    [...path, "second"],
    gapPixels,
    handles,
  );
}

interface PixelBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function splitAtPath(
  layout: LayoutNode,
  path: PaneSplitPath,
  canvas: PaneCanvasSize,
  gapPixels: number,
): { node: Extract<LayoutNode, { type: "split" }>; bounds: PixelBounds } | null {
  let node = layout;
  let bounds: PixelBounds = { left: 0, top: 0, right: canvas.width, bottom: canvas.height };
  for (const segment of path) {
    if (node.type === "leaf") return null;
    const ratio = node.ratio / 10_000;
    if (node.axis === "horizontal") {
      const split = bounds.left + (bounds.right - bounds.left) * ratio;
      bounds =
        segment === "first"
          ? { ...bounds, right: split - gapPixels * ratio }
          : { ...bounds, left: split + gapPixels * (1 - ratio) };
    } else {
      const split = bounds.top + (bounds.bottom - bounds.top) * ratio;
      bounds =
        segment === "first"
          ? { ...bounds, bottom: split - gapPixels * ratio }
          : { ...bounds, top: split + gapPixels * (1 - ratio) };
    }
    node = node[segment];
  }
  return node.type === "split" ? { node, bounds } : null;
}

function minimumPaneExtent(
  layout: LayoutNode,
  axis: "horizontal" | "vertical",
  gapPixels: number,
  minPanePixels: number,
): number {
  if (layout.type === "leaf") return minPanePixels;
  const first = minimumPaneExtent(layout.first, axis, gapPixels, minPanePixels);
  const second = minimumPaneExtent(layout.second, axis, gapPixels, minPanePixels);
  return layout.axis === axis ? first + gapPixels + second : Math.max(first, second);
}

function updateSplitAtPath(
  layout: LayoutNode,
  path: PaneSplitPath,
  update: (split: Extract<LayoutNode, { type: "split" }>) => Extract<LayoutNode, { type: "split" }>,
): LayoutNode {
  if (layout.type === "leaf") return layout;
  const [segment, ...remaining] = path;
  if (!segment) return update(layout);
  const child = layout[segment];
  const nextChild = updateSplitAtPath(child, remaining, update);
  return nextChild === child ? layout : { ...layout, [segment]: nextChild };
}

function clampRatio(ratio: number) {
  return Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, Math.round(ratio)));
}

function interpolateEdge(start: Edge, end: Edge, ratio: number): Edge {
  return {
    percent: start.percent + (end.percent - start.percent) * ratio,
    pixels: start.pixels + (end.pixels - start.pixels) * ratio,
  };
}

function subtractEdges(end: Edge, start: Edge): Edge {
  return {
    percent: end.percent - start.percent,
    pixels: end.pixels - start.pixels,
  };
}

function edgeValue({ percent, pixels }: Edge) {
  const roundedPercent = Number(percent.toFixed(4));
  const roundedPixels = Number(pixels.toFixed(4));
  if (roundedPixels === 0) return `${roundedPercent}%`;
  return `calc(${roundedPercent}% ${roundedPixels < 0 ? "-" : "+"} ${Math.abs(roundedPixels)}px)`;
}
