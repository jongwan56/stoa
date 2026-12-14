/** A token count in a few characters: thousands as "k" and millions as "m", rounded ("1234" is "1k"). */
export function shortTokenCount(tokens: number): string {
  if (tokens >= 1e6) return `${Math.round(tokens / 1e6)}m`;
  if (tokens >= 1e3) return `${Math.round(tokens / 1e3)}k`;
  return String(Math.round(tokens));
}

/**
 * How much of the context window is used, in percent; past 100 when a provider reports more than
 * its window holds. None without a count and a window to compare.
 */
export function contextUsedPercent(used?: number | null, limit?: number | null): number | null {
  if (used == null || limit == null) return null;
  const usable = Number.isFinite(used) && Number.isFinite(limit) && used >= 0 && limit > 0;
  return usable ? (used / limit) * 100 : null;
}
