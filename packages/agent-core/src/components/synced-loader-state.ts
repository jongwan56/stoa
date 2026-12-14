export const SYNCED_LOADER_DURATION_MS = 950;
const path: readonly number[] = [0, 1, 3, 5, 4, 2];
const trail = [1, 0.78, 0.56, 0.34, 0, 0];
export const SYNCED_LOADER_DOT_COUNT = path.length;

export function getSyncedLoaderStep(time: number) {
  const cycle = time % SYNCED_LOADER_DURATION_MS;
  return Math.floor((cycle * path.length) / SYNCED_LOADER_DURATION_MS);
}

export function getSyncedLoaderDotOpacity(step: number, dot: number) {
  if (!Number.isInteger(step) || step < 0 || step >= path.length) return 0;
  const position = path.indexOf(dot);
  if (position < 0) return 0;
  const distance = (step - position + path.length) % path.length;
  return trail[distance];
}
