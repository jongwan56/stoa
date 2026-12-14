import type { UnsupportedTimelineItem } from "./agent-types.js";

/**
 * What a provider sent that the conversation cannot draw or answer stays in the Pane as an
 * unsupported item or request with a capped copy of what it carried, instead of being dropped or
 * answered for the user (Stoa patch 0020).
 */

/** The most characters of an unsupported item's or request's raw copy. */
export const UNSUPPORTED_RAW_LIMIT = 4_000;

/** The timeline item types this protocol draws. Any other type is a newer Host's item. */
export const KNOWN_TIMELINE_ITEM_TYPES: ReadonlySet<string> = new Set([
  "user_message",
  "assistant_message",
  "reasoning",
  "tool_call",
  "todo",
  "error",
  "turn_outcome",
  "notification",
  "compaction",
  "plugin",
  "unsupported",
]);

export interface UnsupportedRaw {
  raw: string;
  truncated?: true;
}

/** `value` as indented JSON (a string as it is), cut to `limit` characters. */
export function formatUnsupportedRaw(
  value: unknown,
  limit = UNSUPPORTED_RAW_LIMIT,
): UnsupportedRaw {
  let text: string;
  try {
    text = typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? String(value));
  } catch {
    text = String(value);
  }
  if (text.length <= limit) return { raw: text };
  let end = limit;
  // Never end on the first half of a surrogate pair.
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { raw: text.slice(0, end), truncated: true };
}

/** The unsupported item for what `provider` sent as `kind`. */
export function unsupportedTimelineItem(
  provider: string | undefined,
  kind: string,
  value: unknown,
): UnsupportedTimelineItem {
  return {
    type: "unsupported",
    ...(provider ? { provider } : {}),
    kind,
    ...formatUnsupportedRaw(value),
  };
}

/**
 * A timeline item whose type this protocol does not know, as an unsupported item named by that
 * type. Anything else is returned as it is.
 */
export function unknownTimelineItemAsUnsupported(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const type = (value as { type?: unknown }).type;
  if (typeof type !== "string" || KNOWN_TIMELINE_ITEM_TYPES.has(type)) return value;
  return unsupportedTimelineItem(undefined, type, value);
}
