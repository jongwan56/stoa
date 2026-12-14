import type { KeyName } from "@stoa/agent-core/shortcut-labels";

export function normalizeDisplayChord(chord?: KeyName[][], keys?: KeyName[]) {
  if (chord) {
    if (!chord.length || !chord.every((step) => step.length > 0)) return null;
    return chord;
  }
  return keys?.length ? [keys] : null;
}
