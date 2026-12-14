export function getScrollOffsetToRevealItem({
  currentOffset: offset,
  viewportHeight: height,
  itemTop: top,
  itemHeight: length,
}: {
  currentOffset: number;
  viewportHeight: number;
  itemTop: number;
  itemHeight: number;
}) {
  if (height <= 0) return offset;
  const revealAt = top < offset ? top : top + length - height;
  if (top < offset || revealAt > offset) return Math.max(0, revealAt);
  return offset;
}
