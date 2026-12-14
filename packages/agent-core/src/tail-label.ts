/**
 * A label that, when it does not fit, ends on a whole word and an ellipsis ("Ten second…") rather
 * than inside a word. Every shortening is measured; the label shows whole when it fits, else the
 * longest shortening that fits, else clipped (not even its first word fits).
 */

/**
 * The label's shortenings at its word breaks, shortest first: "Ten second stream" gives "Ten…" and
 * "Ten second…".
 */
export function wordShortenings(label: string): string[] {
  const words = label.trim().split(/\s+/);
  return words.slice(0, -1).map((_, last) => `${words.slice(0, last + 1).join(" ")}…`);
}

/** What the label shows; it stays hidden while `measuring`. */
export type TailFit =
  | { kind: "measuring" }
  | { kind: "full" }
  | { kind: "clipped" }
  | { kind: "shortened"; text: string };

/** The widths drawn: the room the label has, the whole label, and each shortening in order. */
export interface TailWidths {
  room?: number;
  full?: number;
  shortened: readonly (number | undefined)[];
}

/** Half a pixel the layout may round the room differently from the text. */
const ROUNDING = 0.5;

/** What the label shows given `shortenings` and their measured `widths`. */
export function fitTail(shortenings: readonly string[], widths: TailWidths): TailFit {
  const { room, full, shortened } = widths;
  if (room === undefined || full === undefined) return { kind: "measuring" };
  if (full <= room + ROUNDING) return { kind: "full" };
  if (shortenings.some((_, index) => shortened[index] === undefined)) return { kind: "measuring" };
  const fits = shortenings.filter((_, index) => (shortened[index] ?? room + 1) <= room);
  const longest = fits.at(-1);
  return longest === undefined ? { kind: "clipped" } : { kind: "shortened", text: longest };
}
