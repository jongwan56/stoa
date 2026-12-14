/**
 * Where a list's keyboard choice goes from `index` when it moves `step` among `count` items,
 * wrapping at both ends. With no choice yet (a negative `index`), moving down starts on the first
 * item and moving up on the last. An empty list has no choice (-1).
 */
export function stepIndex(index: number, count: number, step: 1 | -1): number {
  if (count < 1) return -1;
  if (index < 0) return step > 0 ? 0 : count - 1;
  return ((((index % count) + step) % count) + count) % count;
}
