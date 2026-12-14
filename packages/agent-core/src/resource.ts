/**
 * Data the Agent Pane reads from a Host or from browser storage, cached by key.
 *
 * An entry keeps the last value, the last failure and whether a load runs, in one signal, so views
 * reading it redraw when it changes. Readers keep an entry: when a reader
 * starts and the value has aged, it loads again; after the last reader goes the entry stays for
 * `keepFor` and is then dropped. One load runs per entry at a time and everyone who asks meanwhile
 * shares it.
 */
import { toErrorMessage } from "@stoa/agent-core/request-error";
import {
  type Accessor,
  computed,
  effect,
  onCleanup,
  type Signal,
  signal,
  untrack,
} from "@stoa/view/reactive";

export type ResourceKey = readonly unknown[];
export type ResourceStatus = "pending" | "success" | "error";

export interface ResourceState<T> {
  /** The last value loaded, kept while a refresh runs or after it fails. */
  readonly data: T | undefined;
  readonly error: Error | null;
  /** `pending` until a first value or failure arrives. */
  readonly status: ResourceStatus;
  /** Whether a load runs, the first one or a refresh. */
  readonly loading: boolean;
}

export interface ResourceOptions<T> {
  key: ResourceKey;
  load(signal: AbortSignal): Promise<T>;
  /** How long a loaded value stays current, in milliseconds (0 by default; `Infinity` keeps it). */
  freshFor?: number;
  /** How long the entry stays after its last reader goes, in milliseconds (five minutes by default). */
  keepFor?: number;
  /** Whether every reader that starts loads again, even while the value is current. */
  reloadOnRead?: boolean;
  /** Whether an aged value loads again when the page is shown again (default yes). */
  refreshOnShow?: boolean;
  /** Whether an aged value loads again when the network returns (default yes). */
  refreshOnReconnect?: boolean;
  /** How many more times a failed load runs, and how long it waits first, by failures so far. */
  retry?: { times: number; wait(failures: number): number };
  /** Whether this reader lets the entry load. A reader that may not still reads and keeps it. */
  enabled?: boolean;
}

/** What a reader asks beyond the entry: keep the previous key's value while a new key first loads. */
export interface ReaderOptions<T> extends ResourceOptions<T> {
  keepPrevious?: boolean;
  /** `false` reads whatever the cache holds without keeping or loading the entry. */
  observe?: boolean;
}

const KEEP_FOR = 5 * 60_000;
const IDLE: ResourceState<never> = Object.freeze({
  data: undefined,
  error: null,
  status: "pending",
  loading: false,
});
const ignore = () => {};

/** A stable text for a key: equal arrays and objects with the same fields in any order match. */
export function resourceKeyId(key: ResourceKey): string {
  return JSON.stringify(key, (_, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const fields = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(fields)
        .sort()
        .map((name) => [name, fields[name]]),
    );
  });
}

function startsWith(key: ResourceKey, prefix: ResourceKey) {
  return (
    key.length >= prefix.length &&
    resourceKeyId(key.slice(0, prefix.length)) === resourceKeyId(prefix)
  );
}

/** Whether two loaded values hold the same data: plain arrays and objects compare by content. */
function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((item, i) => same(item, b[i]));
  }
  const plain = (value: object) => Object.getPrototypeOf(value) === Object.prototype;
  if (!plain(a) || !plain(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const names = Object.keys(left);
  return (
    names.length === Object.keys(right).length &&
    names.every((name) => Object.hasOwn(right, name) && same(left[name], right[name]))
  );
}

function asError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error(toErrorMessage(reason));
}

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

async function attempt<T>(options: ResourceOptions<T>, signal: AbortSignal): Promise<T> {
  for (let failures = 0; ; failures++) {
    try {
      return await options.load(signal);
    } catch (reason) {
      const retry = options.retry;
      if (signal.aborted || !retry || failures >= retry.times) throw reason;
      await pause(retry.wait(failures), signal);
    }
  }
}

type Reader<T> = () => ResourceOptions<T>;

class Entry<T> {
  readonly state: Signal<ResourceState<T>> = signal(IDLE);
  readonly readers = new Set<{ options: Reader<T> }>();
  options: Reader<T> | null = null;
  loadedAt = 0;
  invalid = false;
  run: { abort: AbortController; done: Promise<T> } | null = null;
  timer: ReturnType<typeof setTimeout> | undefined;
  constructor(readonly key: ResourceKey) {}

  change(next: Partial<ResourceState<T>>) {
    this.state.set({ ...this.state.peek(), ...next });
  }

  get active() {
    for (const reader of this.readers) if (reader.options().enabled !== false) return true;
    return false;
  }

  get stale() {
    const freshFor = this.options?.().freshFor ?? 0;
    return (
      this.state.peek().data === undefined || this.invalid || Date.now() - this.loadedAt >= freshFor
    );
  }

  load(options = this.options?.()): Promise<T> {
    if (this.run) return this.run.done;
    if (!options) return Promise.reject(new Error("Nothing loads this resource"));
    const abort = new AbortController();
    const current = () => this.run?.abort === abort;
    const done = attempt(options, abort.signal).then(
      (data) => {
        if (current()) {
          this.run = null;
          this.loadedAt = Date.now();
          this.invalid = false;
          // A reload that brings the same data keeps the value readers already hold.
          const previous = this.state.peek().data;
          const kept = same(previous, data) ? (previous as T) : data;
          this.state.set({ data: kept, error: null, status: "success", loading: false });
          return kept;
        }
        return data;
      },
      (reason: unknown) => {
        const error = asError(reason);
        if (current()) {
          this.run = null;
          this.change({ error, status: "error", loading: false });
        }
        throw error;
      },
    );
    this.run = { abort, done };
    this.change({ loading: true });
    return done;
  }

  /** Stops the running load; whatever it still returns is ignored. */
  cancel() {
    if (!this.run) return;
    this.run.abort.abort();
    this.run = null;
    this.change({ loading: false });
  }

  reload() {
    this.cancel();
    return this.load();
  }
}

export class ResourceCache {
  private readonly entries = new Map<string, Entry<unknown>>();
  /** Changes when an entry is added or dropped, so a reader of a missing key sees it arrive. */
  private readonly membership = signal(0);

  private entry<T>(key: ResourceKey): Entry<T> {
    const id = resourceKeyId(key);
    let entry = this.entries.get(id) as Entry<T> | undefined;
    if (!entry) {
      entry = new Entry<T>(key);
      this.entries.set(id, entry as Entry<unknown>);
      this.membership.update((count) => count + 1);
    }
    clearTimeout(entry.timer);
    return entry;
  }

  /** Drops the entry `keepFor` after its last reader went, once no load runs. */
  private expire(entry: Entry<unknown>) {
    clearTimeout(entry.timer);
    const keepFor = entry.options?.().keepFor ?? KEEP_FOR;
    if (entry.readers.size > 0 || keepFor === Infinity) return;
    entry.timer = setTimeout(() => {
      if (entry.readers.size > 0) return;
      if (entry.run) {
        void entry.run.done.catch(ignore).then(() => this.expire(entry));
        return;
      }
      const id = resourceKeyId(entry.key);
      if (this.entries.get(id) !== entry) return;
      this.entries.delete(id);
      this.membership.update((count) => count + 1);
    }, keepFor);
  }

  private matching(prefix: ResourceKey, exact = false): Entry<unknown>[] {
    if (!exact) return [...this.entries.values()].filter(({ key }) => startsWith(key, prefix));
    const entry = this.entries.get(resourceKeyId(prefix));
    return entry ? [entry] : [];
  }

  /** The entry's state, read reactively; a key nobody loaded reads as pending. */
  read<T>(key: ResourceKey): ResourceState<T> {
    this.membership();
    const entry = this.entries.get(resourceKeyId(key)) as Entry<T> | undefined;
    return entry ? entry.state() : IDLE;
  }

  /** The entry's value without subscribing. */
  peek<T>(key: ResourceKey): T | undefined {
    return untrack(() => this.read<T>(key).data);
  }

  /**
   * Starts reading the entry `options().key` names, loading it when the reader may and the value
   * has aged. `options` is read again whenever the entry loads. Returns the reader's release.
   */
  hold<T>(options: Reader<T>): () => void {
    return untrack(() => {
      const first = options();
      const entry = this.entry<T>(first.key);
      const reader = { options };
      entry.readers.add(reader);
      entry.options = options;
      if (first.enabled !== false && (first.reloadOnRead || entry.stale))
        void entry.load().catch(ignore);
      return () => {
        if (!entry.readers.delete(reader)) return;
        if (entry.options === options)
          entry.options = [...entry.readers].at(-1)?.options ?? options;
        this.expire(entry as Entry<unknown>);
      };
    });
  }

  /**
   * The current value, loading it first when it has aged or `fresh` asks for a new one (which stops
   * a load already running).
   */
  fetch<T>(options: ResourceOptions<T>, { fresh = false } = {}): Promise<T> {
    const entry = this.entry<T>(options.key);
    if (entry.readers.size === 0) {
      entry.options = () => options;
      this.expire(entry as Entry<unknown>);
    }
    if (fresh) entry.cancel();
    else if (!entry.stale) return Promise.resolve(entry.state.peek().data as T);
    return entry.load(options);
  }

  /** Replaces the value, as if it had just loaded. */
  set<T>(key: ResourceKey, data: T) {
    const entry = this.entry<T>(key);
    entry.loadedAt = Date.now();
    entry.invalid = false;
    entry.change({ data, error: null, status: "success" });
    if (entry.readers.size === 0) this.expire(entry as Entry<unknown>);
  }

  /** Loads the entry again now if a reader that may load reads it. */
  reload(key: ResourceKey): Promise<void> {
    const loads = this.matching(key, true)
      .filter((entry) => entry.active)
      .map((entry) => entry.reload().catch(ignore));
    return Promise.all(loads).then(ignore);
  }

  /**
   * Marks the entries under `prefix` aged: those being read load again now, the others when a
   * reader next starts. `filter` narrows the entries by key.
   */
  invalidate(prefix: ResourceKey, filter?: (key: ResourceKey) => boolean): Promise<void> {
    const loads: Promise<unknown>[] = [];
    for (const entry of this.matching(prefix)) {
      if (filter && !filter(entry.key)) continue;
      entry.invalid = true;
      if (entry.active) loads.push(entry.reload().catch(ignore));
    }
    return Promise.all(loads).then(ignore);
  }

  /** Forgets the entry's value and failure, then loads it again if it is being read. */
  reset(key: ResourceKey) {
    for (const entry of this.matching(key, true)) {
      entry.cancel();
      entry.loadedAt = 0;
      entry.invalid = false;
      entry.state.set(IDLE);
      if (entry.active) void entry.load().catch(ignore);
    }
  }

  /** Loads the entry `key` names again if it is being read and its value has aged. */
  refreshStale(key: ResourceKey) {
    for (const entry of this.matching(key, true))
      if (entry.active && entry.stale) void entry.load().catch(ignore);
  }

  /**
   * Loads the aged entries being read that refresh when the page is shown again or when the network
   * returns, as `cause` says.
   */
  refreshOnReturn(cause: "shown" | "reconnected") {
    for (const entry of this.entries.values()) {
      if (!entry.active || !entry.stale) continue;
      const options = entry.options?.();
      const refresh = cause === "shown" ? options?.refreshOnShow : options?.refreshOnReconnect;
      if (refresh !== false) void entry.load().catch(ignore);
    }
  }

  /** The values held, for the memory inventory. */
  values(): unknown[] {
    return [...this.entries.values()].map((entry) => entry.state.peek().data);
  }

  get size() {
    return this.entries.size;
  }

  clear() {
    for (const entry of this.entries.values()) {
      clearTimeout(entry.timer);
      entry.cancel();
    }
    this.entries.clear();
    this.membership.update((count) => count + 1);
  }
}

export function createResourceCache() {
  return new ResourceCache();
}

/**
 * Shows `previous` in place of a new key's first load, as a loaded value, so a list does not empty
 * while its next result arrives.
 */
export function withPrevious<T>(
  state: ResourceState<T>,
  previous: T | undefined,
): ResourceState<T> {
  if (state.data !== undefined || state.status !== "pending" || previous === undefined)
    return state;
  return { ...state, data: previous, status: "success" };
}

export interface Resource<T> extends Accessor<ResourceState<T>> {
  data: Accessor<T | undefined>;
  error: Accessor<Error | null>;
  status: Accessor<ResourceStatus>;
  loading: Accessor<boolean>;
}

/**
 * Reads the entry `options` names in the current scope, holding it until the scope goes. The
 * reader follows `options` as it changes; `null` reads nothing.
 */
export function resource<T>(
  cache: ResourceCache,
  options: Accessor<ReaderOptions<T> | null>,
): Resource<T> {
  const current = computed(options);
  const held = computed(() => {
    const read = current();
    if (!read || read.observe === false) return null;
    return `${resourceKeyId(read.key)}\n${read.enabled !== false}`;
  });
  effect(() => {
    if (held() === null) return;
    onCleanup(cache.hold(() => untrack(current) as ResourceOptions<T>));
  });
  let previous: T | undefined;
  const state = computed(() => {
    const read = current();
    if (!read) return IDLE as ResourceState<T>;
    const found = cache.read<T>(read.key);
    if (found.data !== undefined) previous = found.data;
    return read.keepPrevious ? withPrevious(found, previous) : found;
  });
  const view = (() => state()) as Resource<T>;
  view.data = () => state().data;
  view.error = () => state().error;
  view.status = () => state().status;
  view.loading = () => state().loading;
  return view;
}

export type ActionStatus = "idle" | "pending" | "success" | "error";
export interface ActionState {
  readonly status: ActionStatus;
  readonly error: Error | null;
}

export interface Action<Input, Output> {
  (input: Input): Promise<Output>;
  /** The state of the latest call. */
  state: Accessor<ActionState>;
}

/** An async change whose latest call's progress and failure are signals. */
export function action<Input, Output>(
  run: (input: Input) => Promise<Output>,
): Action<Input, Output> {
  const state = signal<ActionState>({ status: "idle", error: null });
  let latest = 0;
  const call = (async (input: Input) => {
    const id = ++latest;
    state.set({ status: "pending", error: null });
    try {
      const output = await run(input);
      if (id === latest) state.set({ status: "success", error: null });
      return output;
    } catch (reason) {
      if (id === latest) state.set({ status: "error", error: asError(reason) });
      throw reason;
    }
  }) as Action<Input, Output>;
  call.state = state;
  return call;
}
