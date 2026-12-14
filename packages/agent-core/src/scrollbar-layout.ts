export const WEB_SCROLLBAR_WIDTH = "thin";
export const WEB_SCROLLBAR_SIZE_PX = 8;
export const WEB_SCROLLBAR_RESTING_OPACITY = 0.4;

export function webScrollbarThumbColor(color: string, opacity = WEB_SCROLLBAR_RESTING_OPACITY) {
  return `color-mix(in srgb, ${color} ${opacity * 100}%, transparent)`;
}

export function webScrollbarColor(color: string) {
  const thumb = webScrollbarThumbColor(color);
  return [thumb, "transparent"].join(" ");
}

export type OverlayScrollbarGeometryInput = {
  viewportSize: number;
  contentSize: number;
  offset: number;
  minThumbSize?: number;
};

export type OverlayScrollbarGeometry = {
  isVisible: boolean;
  maxScrollOffset: number;
  thumbSize: number;
  thumbOffset: number;
  maxThumbOffset: number;
};

function fraction(value: number) {
  return Math.max(0, Math.min(value, 1));
}

const hidden: OverlayScrollbarGeometry = {
  isVisible: false,
  maxScrollOffset: 0,
  thumbSize: 0,
  thumbOffset: 0,
  maxThumbOffset: 0,
};

export function computeOverlayScrollbarGeometry({
  viewportSize,
  contentSize,
  offset,
  minThumbSize = 36,
}: OverlayScrollbarGeometryInput): OverlayScrollbarGeometry {
  if (
    !Number.isFinite(viewportSize) ||
    !Number.isFinite(contentSize) ||
    viewportSize <= 0 ||
    contentSize <= viewportSize
  )
    return hidden;

  const maxScrollOffset = contentSize - viewportSize;
  const min = Number.isFinite(minThumbSize) ? Math.max(0, minThumbSize) : 36;
  const thumbSize = Math.min(
    viewportSize,
    Math.max(min, (viewportSize * viewportSize) / contentSize),
  );
  const maxThumbOffset = viewportSize - thumbSize;
  const thumbOffset = fraction(offset / maxScrollOffset) * maxThumbOffset;
  return { isVisible: true, maxScrollOffset, thumbSize, thumbOffset, maxThumbOffset };
}

export function scrollOffsetFromThumbDrag({
  startOffset,
  dragDelta,
  maxScrollOffset,
  maxThumbOffset,
}: {
  startOffset: number;
  dragDelta: number;
  maxScrollOffset: number;
  maxThumbOffset: number;
}): number {
  if (maxScrollOffset <= 0) return Math.min(0, Math.max(0, startOffset));
  const drag = maxThumbOffset <= 0 ? 0 : dragDelta * (maxScrollOffset / maxThumbOffset);
  return Math.min(maxScrollOffset, Math.max(0, startOffset + drag));
}
