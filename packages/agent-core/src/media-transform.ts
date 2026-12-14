/**
 * The arithmetic of zooming and panning a picture in a box. The picture is first fitted in the
 * box, centered; a transform then scales it about its center and moves it by `x` and `y`.
 */

export interface Size {
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

/** How far the fitted picture is moved from the box's middle and how much it is scaled. */
export interface MediaTransform extends Point {
  scale: number;
}

/** The scales a reader may zoom to. */
export interface ScaleRange {
  minScale: number;
  maxScale: number;
}

/** Room kept around the fitted picture, and the largest it may be fitted at. */
export interface FitBounds {
  padding?: number;
  maxWidth?: number;
  maxHeight?: number;
}

/** A box, the picture as fitted in it, and the scales allowed. */
export interface MediaFrame {
  box: Size;
  media: Size;
  limits: ScaleRange;
}

/** The picture as fitted: unscaled and centered. */
export const FITTED: MediaTransform = { x: 0, y: 0, scale: 1 };

/** `value` no higher than `high`, then no lower than `low`. */
const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));

/** `content` scaled to fit `box` less its padding and within the bounds, keeping its shape. */
export function fitSize(content: Size, box: Size, bounds: FitBounds = {}): Size {
  if (content.width <= 0 || content.height <= 0) return { width: 0, height: 0 };
  const padding = bounds.padding ?? 0;
  const room = {
    width: clamp(box.width - padding * 2, 0, bounds.maxWidth ?? Infinity),
    height: clamp(box.height - padding * 2, 0, bounds.maxHeight ?? Infinity),
  };
  const ratio = Math.min(room.width / content.width, room.height / content.height);
  return { width: ratio * content.width, height: ratio * content.height };
}

/** Whether `point` of the box falls on the picture as `transform` places it. */
export function hitsMedia({ box, media }: MediaFrame, point: Point, transform: MediaTransform) {
  const fromCenterX = point.x - box.width / 2 - transform.x;
  const fromCenterY = point.y - box.height / 2 - transform.y;
  return (
    Math.abs(fromCenterX) * 2 <= media.width * transform.scale &&
    Math.abs(fromCenterY) * 2 <= media.height * transform.scale
  );
}

/** An offset kept to what lets a picture `size` wide stay over a box `room` wide; none if smaller. */
function keepOver(offset: number, size: number, room: number) {
  const slack = (size - room) / 2;
  return slack > 0 ? clamp(offset, -slack, slack) : 0;
}

/** `transform` with its scale within the limits and the picture moved no further than its edges. */
function settle({ box, media, limits }: MediaFrame, transform: MediaTransform): MediaTransform {
  const scale = clamp(transform.scale, limits.minScale, limits.maxScale);
  return {
    x: keepOver(transform.x, media.width * scale, box.width),
    y: keepOver(transform.y, media.height * scale, box.height),
    scale,
  };
}

/** Zooms to `scale` (within the limits) keeping the picture's spot under `point` where it is. */
export function zoomAround(
  frame: MediaFrame,
  transform: MediaTransform,
  scale: number,
  point: Point,
): MediaTransform {
  const next = clamp(scale, frame.limits.minScale, frame.limits.maxScale);
  const growth = next / transform.scale;
  const px = point.x - frame.box.width / 2;
  const py = point.y - frame.box.height / 2;
  return settle(frame, {
    x: px - (px - transform.x) * growth,
    y: py - (py - transform.y) * growth,
    scale: next,
  });
}

/** Moves the picture by `delta`, no further than its edges allow. */
export function panBy(frame: MediaFrame, transform: MediaTransform, delta: Point): MediaTransform {
  return settle(frame, { ...transform, x: transform.x + delta.x, y: transform.y + delta.y });
}
