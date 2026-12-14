/**
 * The arithmetic of the conversation's virtual rows: where each older row sits in its lane, from
 * the heights drawn so far (or an estimate for a row not drawn yet), and which rows the reader can
 * see. Free of the DOM, so it is tested directly.
 */

/** Row heights as drawn, by row id, each at the column width it was drawn at. */
export interface RowHeights {
  /** The height `id` was drawn at, if it was drawn at this `width`. */
  get(id: string, width: number): number | undefined;
  /** Remembers a drawn height; true if it differs from what was remembered for that width. */
  set(id: string, width: number, height: number): boolean;
}

export function createRowHeights(): RowHeights {
  const drawn = new Map<string, { width: number; height: number }>();
  return {
    get(id, width) {
      const entry = drawn.get(id);
      return entry && entry.width === width ? entry.height : undefined;
    },
    set(id, width, height) {
      const entry = drawn.get(id);
      if (entry && entry.width === width && entry.height === height) return false;
      drawn.set(id, { width, height });
      return true;
    },
  };
}

/**
 * Where each row starts in a lane of rows of `heights`, followed by where the last one ends (the
 * lane's height).
 */
export function laneOffsets(heights: readonly number[]): number[] {
  const offsets = new Array<number>(heights.length + 1);
  let top = 0;
  for (let index = 0; index < heights.length; index++) {
    offsets[index] = top;
    top += heights[index] ?? 0;
  }
  offsets[heights.length] = top;
  return offsets;
}

/** The first row whose bottom is below `y`, or the row count if none is. */
function firstEndingBelow(offsets: readonly number[], y: number): number {
  const count = offsets.length - 1;
  let low = 0;
  let high = count;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((offsets[middle + 1] ?? 0) > y) high = middle;
    else low = middle + 1;
  }
  return low;
}

/**
 * The rows of a lane to draw for a reader who sees `[top, top + height)` of it: those in view and
 * `overscan` more on each side, then `pinned` rows wherever they are, in lane order.
 */
export function rowsToDraw(input: {
  offsets: readonly number[];
  top: number;
  height: number;
  overscan: number;
  pinned?: Iterable<number>;
}): number[] {
  const { offsets, top, height, overscan } = input;
  const count = offsets.length - 1;
  if (count <= 0) return [];
  const bottom = top + Math.max(height, 0);
  let first = Math.min(firstEndingBelow(offsets, top), count - 1);
  let last = first;
  while (last + 1 < count && (offsets[last + 1] ?? 0) < bottom) last++;
  first = Math.max(0, first - overscan);
  last = Math.min(count - 1, last + overscan);
  const drawn = new Set<number>();
  for (let index = first; index <= last; index++) drawn.add(index);
  for (const index of input.pinned ?? []) if (index >= 0 && index < count) drawn.add(index);
  return [...drawn].sort((a, b) => a - b);
}
