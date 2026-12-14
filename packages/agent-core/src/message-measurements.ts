/**
 * Heights the conversation list guesses for rows it has not drawn, so the scrollbar and the rows
 * around keep their places while rows come and go. An answer drawn once is remembered at the width
 * it was drawn at; other rows take a size by kind.
 */
import type { StreamItem } from "./transcript";

type Measurement = { markdown: string; width: number };
const maxMeasurements = 1000;
const recent = new Map<string, number>();

function measurementKey({ markdown, width }: Measurement): string | undefined {
  if (markdown.length === 0 || !Number.isFinite(width) || width <= 0) return;
  let fingerprint = 0x811c9dc5;
  for (let offset = 0; offset < markdown.length; offset += 1) {
    fingerprint = Math.imul(fingerprint ^ markdown.charCodeAt(offset), 0x01000193);
  }
  return `${Math.round(width)}/${markdown.length}/${fingerprint >>> 0}`;
}

function refreshMeasurement(key: string, height: number) {
  recent.delete(key);
  recent.set(key, height);
  if (recent.size > maxMeasurements) {
    const entry = recent.keys().next();
    if (!entry.done) recent.delete(entry.value);
  }
  return height;
}

/** Remembers the drawn height of the answer `markdown` at `width`; the height kept, if any. */
export function rememberAnswerHeight(input: Measurement & { height: number }): number | null {
  if (!Number.isFinite(input.height) || input.height <= 0) return null;
  const key = measurementKey(input);
  return key ? refreshMeasurement(key, Math.ceil(input.height)) : null;
}

/** The height the answer `markdown` was drawn at at `width`, or null if it has not been. */
export function measuredAnswerHeight(markdown: string, width: number): number | null {
  const key = measurementKey({ markdown, width });
  if (!key) return null;
  const previous = recent.get(key);
  return previous === undefined ? null : refreshMeasurement(key, previous);
}

export function forgetAnswerHeights(): void {
  recent.clear();
}

const initialRowSize: Partial<Record<StreamItem["kind"], number>> = {
  tool_call: 40,
  thought: 40,
  turn_summary: 40,
  unsupported: 40,
  todo_list: 144,
  notification: 88,
  compaction: 72,
};

/** The height to reserve for `row` in a list `width` wide before it is drawn. */
export function rowHeightGuess(row: StreamItem, width: number) {
  if (row.kind === "user_message") return row.images?.length ? 220 : 96;
  if (row.kind === "assistant_message") return measuredAnswerHeight(row.text, width) ?? 220;
  return initialRowSize[row.kind] ?? 120;
}
