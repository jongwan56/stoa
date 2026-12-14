/**
 * What the page holds, for `stoa.web.inventory`: each part of the app registers a reading of
 * its own state, so telemetry can attribute the WebView's memory without loading that part. A
 * reading is a count or an estimated size; sizes are taken at most every `SIZE_INTERVAL_MS`,
 * since serializing what the page holds is not free.
 */
export type InventoryReading = () => number;

const readings = new Map<string, InventoryReading>();
const SIZE_INTERVAL_MS = 5 * 60_000;
const sizes = new Map<string, { at: number; value: number }>();

/** Registers `kind`'s reading; a later registration of the same kind replaces it. */
export function registerInventory(kind: string, read: InventoryReading): void {
  readings.set(kind, read);
}

/** Registers a size that is expensive to read; it is read again at most every five minutes. */
export function registerInventorySize(kind: string, read: InventoryReading): void {
  readings.set(kind, () => {
    const now = Date.now();
    const cached = sizes.get(kind);
    if (cached && now - cached.at < SIZE_INTERVAL_MS) return cached.value;
    const value = read();
    sizes.set(kind, { at: now, value });
    return value;
  });
}

/** Every registered reading; one that fails is left out. */
export function readInventory(): Map<string, number> {
  const values = new Map<string, number>();
  for (const [kind, read] of readings) {
    try {
      const value = read();
      if (Number.isFinite(value)) values.set(kind, value);
    } catch {
      // A reading never breaks telemetry.
    }
  }
  return values;
}

/** The serialized size of `value` in UTF-16 code units, or 0 when it cannot be serialized. */
export function serializedSize(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

registerInventory("dom.iframes", () => document.getElementsByTagName("iframe").length);
registerInventory("dom.images", () => document.images.length);
