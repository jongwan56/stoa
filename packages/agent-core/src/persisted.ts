import { type Signal, signal } from "@stoa/view/reactive";

/** How a value meets the JSON this browser keeps under one `localStorage` key. */
export interface StoredFormat<T> {
  /**
   * The value to start from, given what the key holds: the parsed JSON, or `undefined` when the
   * key is empty, unreadable or not JSON.
   */
  read(stored: unknown): T;
  /** The JSON to keep for `value`. */
  write(value: T): unknown;
  /** Milliseconds to wait for more changes before writing; 0 writes on each change. */
  delay?: number;
}

/** A signal kept in `localStorage`; `flush` writes a change that is still waiting. */
export interface Persisted<T> extends Signal<T> {
  flush(): void;
}

const flushers = new Set<() => void>();
let listening = false;

/** Pending writes are saved before the page goes away or into the background. */
function flushWhenLeaving(flush: () => void) {
  flushers.add(flush);
  if (listening || typeof window === "undefined") return;
  listening = true;
  const flushAll = () => {
    for (const pending of flushers) pending();
  };
  window.addEventListener("pagehide", flushAll);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushAll();
  });
}

/** The JSON under `key`; `undefined` when there is none or it is not JSON. */
function load(key: string): unknown {
  let raw: string | null | undefined;
  try {
    raw = globalThis.localStorage?.getItem(key);
  } catch {
    return undefined;
  }
  if (raw == null) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** A signal that starts from what `key` holds and saves each change there. */
export function persisted<T>(key: string, format: StoredFormat<T>): Persisted<T> {
  const value = signal(format.read(load(key)));

  let timer: ReturnType<typeof setTimeout> | undefined;
  let dirty = false;
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    if (!dirty) return;
    dirty = false;
    try {
      globalThis.localStorage?.setItem(key, JSON.stringify(format.write(value.peek())));
    } catch (error) {
      console.warn(`[Stoa] Could not save ${key}`, error);
    }
  };
  const delay = format.delay ?? 0;
  const changed = () => {
    dirty = true;
    if (delay <= 0) flush();
    else timer ??= setTimeout(flush, delay);
  };
  if (delay > 0) flushWhenLeaving(flush);

  const store = (() => value()) as Persisted<T>;
  store.peek = value.peek;
  store.set = (next) => {
    const before = value.peek();
    value.set(next);
    if (value.peek() !== before) changed();
  };
  store.update = (change) => store.set(change(value.peek()));
  store.flush = flush;
  return store;
}
