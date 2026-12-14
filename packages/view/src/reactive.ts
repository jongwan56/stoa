/**
 * Stoa's reactive core: signals, derived values and effects, owned by scopes that dispose what
 * they created.
 *
 * Values are pulled by version. Writing a signal only marks what depends on it; a derived value
 * recomputes when it is read and one of its sources really changed, and an effect reruns once per
 * batch when a source it read changed. Effects nearer the root run first so a list or conditional
 * can reconcile its children before effects inside them read data from the new state.
 */

/** Reads a value and, inside an effect or derived value, subscribes to it. */
export type Accessor<T> = () => T;

export interface Signal<T> extends Accessor<T> {
  /** Replaces the value. Equal values (by the signal's equality) notify nobody. */
  set(value: T): void;
  /** Replaces the value with one computed from the current one. */
  update(change: (value: T) => T): void;
  /** Reads the value without subscribing. */
  peek(): T;
}

export interface Computed<T> extends Accessor<T> {
  /** Reads the value without subscribing. */
  peek(): T;
}

export interface SignalOptions<T> {
  /** Whether a written value counts as unchanged. `false` makes every write a change. */
  equals?: false | ((previous: T, next: T) => boolean);
}

type Cleanup = () => void;

interface Source {
  version: number;
  /** Brings the value up to date; false when it could not (a cycle). */
  refresh(): boolean;
  subscribe(target: Target): void;
  unsubscribe(target: Target): void;
}

interface Target {
  notify(): void;
}

let globalVersion = 0;
let isTracking = false;
let trackSource0: Source | undefined;
let trackVersion0 = 0;
let trackExtra: (Source | number)[] | undefined;
let batchDepth = 0;
let flushId = 0;
const pending: ({ effects: EffectNode[]; next: number } | undefined)[] = [];
let nextDepth = Infinity;

function track(source: Source): void {
  if (!isTracking) return;
  if (trackSource0 === undefined) {
    trackSource0 = source;
    trackVersion0 = source.version;
    return;
  }
  if (trackSource0 === source) return;
  if (trackExtra === undefined) {
    trackExtra = [source, source.version];
    return;
  }
  for (let i = 0; i < trackExtra.length; i += 2) {
    if (trackExtra[i] === source) return;
  }
  trackExtra.push(source, source.version);
}

function hasSource(
  source0: Source | undefined,
  extra: (Source | number)[] | undefined,
  target: Source,
): boolean {
  if (source0 === target) return true;
  if (extra !== undefined) {
    for (let i = 0; i < extra.length; i += 2) {
      if (extra[i] === target) return true;
    }
  }
  return false;
}

/** Whether any source this computation read has changed since it last ran. */
function sourcesChanged(
  source0: Source | undefined,
  version0: number,
  extra: (Source | number)[] | undefined,
): boolean {
  if (source0 !== undefined) {
    if (source0.version !== version0 || !source0.refresh() || source0.version !== version0)
      return true;
  }
  if (extra !== undefined) {
    for (let i = 0; i < extra.length; i += 2) {
      const source = extra[i] as Source;
      const seen = extra[i + 1] as number;
      if (source.version !== seen || !source.refresh() || source.version !== seen) return true;
    }
  }
  return false;
}

class SignalNode<T> implements Source {
  version = 0;
  private target0: Target | undefined;
  private targets: Set<Target> | undefined;
  constructor(
    public value: T,
    private readonly equals: (previous: T, next: T) => boolean,
  ) {}
  refresh(): boolean {
    return true;
  }
  subscribe(target: Target): void {
    if (this.targets !== undefined) {
      this.targets.add(target);
      return;
    }
    if (this.target0 === undefined || this.target0 === target) {
      this.target0 = target;
      return;
    }
    this.targets = new Set([this.target0, target]);
    this.target0 = undefined;
  }
  unsubscribe(target: Target): void {
    if (this.target0 === target) {
      this.target0 = undefined;
      return;
    }
    if (this.targets !== undefined) {
      this.targets.delete(target);
      if (this.targets.size === 0) this.targets = undefined;
    }
  }
  read(): T {
    track(this);
    return this.value;
  }
  write(value: T): void {
    if (this.equals(this.value, value)) return;
    this.value = value;
    this.version++;
    globalVersion++;
    if (this.target0 !== undefined) {
      const target = this.target0;
      batch(() => target.notify());
    } else if (this.targets !== undefined && this.targets.size > 0) {
      batch(() => {
        if (!this.targets) return;
        for (const target of [...this.targets]) target.notify();
      });
    }
  }
}

const OUTDATED = 1;
const NOTIFIED = 2;
const RUNNING = 4;

class ComputedNode<T> implements Source, Target {
  version = 0;
  private value: T | undefined;
  private error: unknown;
  private failed = false;
  private flags = OUTDATED;
  private seenGlobal = -1;
  private source0: Source | undefined;
  private version0 = 0;
  private extra: (Source | number)[] | undefined;
  private target0: Target | undefined;
  private targets: Set<Target> | undefined;
  constructor(
    private readonly compute: () => T,
    private readonly equals: (previous: T, next: T) => boolean,
  ) {}

  private hasTargets(): boolean {
    return this.target0 !== undefined || (this.targets !== undefined && this.targets.size > 0);
  }

  notify(): void {
    if (this.flags & NOTIFIED) return;
    this.flags |= OUTDATED | NOTIFIED;
    if (this.target0 !== undefined) {
      this.target0.notify();
    } else if (this.targets !== undefined && this.targets.size > 0) {
      for (const target of [...this.targets]) target.notify();
    }
  }

  subscribe(target: Target): void {
    const wasIdle = !this.hasTargets();
    if (this.targets !== undefined) {
      this.targets.add(target);
    } else if (this.target0 === undefined || this.target0 === target) {
      this.target0 = target;
    } else {
      this.targets = new Set([this.target0, target]);
      this.target0 = undefined;
    }
    if (wasIdle) {
      // A first subscriber makes this value live: it now hears about its sources' writes.
      this.flags |= OUTDATED;
      if (this.source0 !== undefined) this.source0.subscribe(this);
      if (this.extra !== undefined) {
        for (let i = 0; i < this.extra.length; i += 2) (this.extra[i] as Source).subscribe(this);
      }
    }
  }

  unsubscribe(target: Target): void {
    if (this.target0 === target) {
      this.target0 = undefined;
    } else if (this.targets !== undefined) {
      this.targets.delete(target);
      if (this.targets.size === 0) this.targets = undefined;
    }
    if (!this.hasTargets()) {
      if (this.source0 !== undefined) this.source0.unsubscribe(this);
      if (this.extra !== undefined) {
        for (let i = 0; i < this.extra.length; i += 2) (this.extra[i] as Source).unsubscribe(this);
      }
    }
  }

  refresh(): boolean {
    this.flags &= ~NOTIFIED;
    if (this.flags & RUNNING) return false;
    // A live value hears every write, so it is current unless a source told it otherwise.
    if (this.hasTargets() && !(this.flags & OUTDATED)) return true;
    this.flags &= ~OUTDATED;
    if (this.seenGlobal === globalVersion) return true;
    this.seenGlobal = globalVersion;
    if (this.version > 0 && !sourcesChanged(this.source0, this.version0, this.extra)) return true;

    this.flags |= RUNNING;
    const prevTracking = isTracking;
    const prevS0 = trackSource0;
    const prevV0 = trackVersion0;
    const prevExtra = trackExtra;
    isTracking = true;
    trackSource0 = undefined;
    trackVersion0 = 0;
    trackExtra = undefined;
    let nextS0: Source | undefined;
    let nextV0 = 0;
    let nextExtra: (Source | number)[] | undefined;
    try {
      const value = this.compute();
      if (this.failed || this.version === 0 || !this.equals(this.value as T, value)) {
        this.value = value;
        this.failed = false;
        this.version++;
      }
    } catch (error) {
      this.error = error;
      this.failed = true;
      this.version++;
    } finally {
      nextS0 = trackSource0 as Source | undefined;
      nextV0 = trackVersion0;
      nextExtra = trackExtra as (Source | number)[] | undefined;
      isTracking = prevTracking;
      trackSource0 = prevS0;
      trackVersion0 = prevV0;
      trackExtra = prevExtra;
      this.flags &= ~RUNNING;
    }
    this.replaceSources(nextS0, nextV0, nextExtra);
    return true;
  }

  read(): T {
    if (this.flags & RUNNING) throw new Error("A derived value read itself");
    this.refresh();
    track(this);
    if (this.failed) throw this.error;
    return this.value as T;
  }

  peek(): T {
    const previous = isTracking;
    isTracking = false;
    try {
      return this.read();
    } finally {
      isTracking = previous;
    }
  }

  private replaceSources(
    nextS0: Source | undefined,
    nextV0: number,
    nextExtra: (Source | number)[] | undefined,
  ): void {
    if (this.source0 === nextS0 && this.extra === undefined && nextExtra === undefined) {
      this.version0 = nextV0;
      return;
    }
    const live = this.hasTargets();
    if (live) {
      if (this.source0 !== undefined && !hasSource(nextS0, nextExtra, this.source0))
        this.source0.unsubscribe(this);
      if (this.extra !== undefined) {
        for (let i = 0; i < this.extra.length; i += 2) {
          const source = this.extra[i] as Source;
          if (!hasSource(nextS0, nextExtra, source)) source.unsubscribe(this);
        }
      }
      if (nextS0 !== undefined && !hasSource(this.source0, this.extra, nextS0))
        nextS0.subscribe(this);
      if (nextExtra !== undefined) {
        for (let i = 0; i < nextExtra.length; i += 2) {
          const source = nextExtra[i] as Source;
          if (!hasSource(this.source0, this.extra, source)) source.subscribe(this);
        }
      }
    }
    this.source0 = nextS0;
    this.version0 = nextV0;
    this.extra = nextExtra;
  }
}

/** A scope that owns cleanups, child scopes and context values. */
export class Owner {
  readonly depth: number;
  private cleanup0: Cleanup | undefined;
  private cleanups: Cleanup[] | undefined;
  private child0: Owner | undefined;
  private children: Set<Owner> | undefined;
  private contexts: Map<symbol, unknown> | undefined;
  /** Takes errors thrown while this scope's descendants render or run their effects. */
  errorHandler: ((error: unknown) => void) | undefined;
  disposed = false;
  constructor(
    readonly parent: Owner | null,
    private readonly effect?: EffectNode,
  ) {
    this.depth = parent ? parent.depth + 1 : 0;
    parent?.addChild(this);
  }

  private addChild(child: Owner): void {
    if (this.children !== undefined) {
      this.children.add(child);
      return;
    }
    if (this.child0 === undefined || this.child0 === child) {
      this.child0 = child;
      return;
    }
    this.children = new Set([this.child0, child]);
    this.child0 = undefined;
  }

  private removeChild(child: Owner): void {
    if (this.child0 === child) {
      this.child0 = undefined;
      return;
    }
    this.children?.delete(child);
  }

  addCleanup(cleanup: Cleanup): void {
    if (this.disposed) {
      cleanup();
      return;
    }
    if (this.cleanups !== undefined) {
      this.cleanups.push(cleanup);
      return;
    }
    if (this.cleanup0 === undefined) {
      this.cleanup0 = cleanup;
      return;
    }
    this.cleanups = [this.cleanup0, cleanup];
    this.cleanup0 = undefined;
  }

  provide(key: symbol, value: unknown): void {
    this.contexts ??= new Map();
    this.contexts.set(key, value);
  }

  lookup(key: symbol): { found: boolean; value: unknown } {
    for (let owner: Owner | null = this; owner; owner = owner.parent) {
      if (owner.contexts?.has(key)) return { found: true, value: owner.contexts.get(key) };
    }
    return { found: false, value: undefined };
  }

  /** Disposes the children and runs the cleanups, newest first, keeping the scope usable. */
  reset(): void {
    if (this.child0 !== undefined) {
      const child = this.child0;
      this.child0 = undefined;
      child.dispose();
    } else if (this.children !== undefined) {
      const children = [...this.children];
      this.children = undefined;
      for (let i = children.length - 1; i >= 0; i--) children[i]?.dispose();
    }
    let failure: unknown;
    if (this.cleanup0 !== undefined) {
      const cleanup = this.cleanup0;
      this.cleanup0 = undefined;
      try {
        cleanup();
      } catch (error) {
        failure ??= error;
      }
    } else if (this.cleanups !== undefined) {
      const cleanups = this.cleanups;
      this.cleanups = undefined;
      for (let i = cleanups.length - 1; i >= 0; i--) {
        try {
          cleanups[i]?.();
        } catch (error) {
          failure ??= error;
        }
      }
    }
    this.effect?.unsubscribeAll();
    if (failure !== undefined) throw failure;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.parent?.removeChild(this);
    this.reset();
  }
}

let currentOwner: Owner | null = null;

/** Hands `error` to the nearest scope above `owner` that catches errors; false if none does. */
export function handleError(owner: Owner | null, error: unknown): boolean {
  for (let current = owner; current; current = current.parent) {
    if (current.disposed) continue;
    const handler = current.errorHandler;
    if (handler) {
      handler(error);
      return true;
    }
  }
  return false;
}

type EffectCallback = (() => void) | (() => Cleanup | undefined);

class EffectNode implements Target {
  private flags = 0;
  private lastFlush = 0;
  private runsInFlush = 0;
  private source0: Source | undefined;
  private version0 = 0;
  private extra: (Source | number)[] | undefined;
  private readonly scope: Owner;
  constructor(
    private readonly fn: EffectCallback,
    parent: Owner | null,
  ) {
    this.scope = new Owner(parent, this);
  }

  notify(): void {
    if (this.flags & NOTIFIED || this.scope.disposed) return;
    this.flags |= NOTIFIED;
    const depth = this.scope.depth;
    pending[depth] ??= { effects: [], next: 0 };
    pending[depth].effects.push(this);
    nextDepth = Math.min(nextDepth, depth);
  }

  /** Runs again if a source it read really changed since the last run. */
  flush(): void {
    this.flags &= ~NOTIFIED;
    if (this.scope.disposed || !sourcesChanged(this.source0, this.version0, this.extra)) return;
    if (this.lastFlush !== flushId) {
      this.lastFlush = flushId;
      this.runsInFlush = 0;
    }
    if (++this.runsInFlush > 10_000) throw new Error("Effects kept changing what they read");
    this.run();
  }

  run(): void {
    if (this.flags & RUNNING) throw new Error("An effect wrote a signal it reads");
    // The previous run's effects, scopes and cleanups go before the next run creates its own.
    this.scope.reset();
    this.flags |= RUNNING;
    const prevTracking = isTracking;
    const prevS0 = trackSource0;
    const prevV0 = trackVersion0;
    const prevExtra = trackExtra;
    const previousOwner = currentOwner;
    isTracking = true;
    trackSource0 = undefined;
    trackVersion0 = 0;
    trackExtra = undefined;
    currentOwner = this.scope;
    try {
      const cleanup = this.fn();
      if (typeof cleanup === "function") this.scope.addCleanup(cleanup);
    } catch (error) {
      if (!handleError(this.scope, error)) throw error;
    } finally {
      const nextS0 = trackSource0 as Source | undefined;
      const nextV0 = trackVersion0;
      const nextExtra = trackExtra as (Source | number)[] | undefined;
      isTracking = prevTracking;
      trackSource0 = prevS0;
      trackVersion0 = prevV0;
      trackExtra = prevExtra;
      currentOwner = previousOwner;
      this.flags &= ~RUNNING;
      // An error handler may have disposed this effect while it ran.
      if (!this.scope.disposed) {
        this.source0 = nextS0;
        this.version0 = nextV0;
        this.extra = nextExtra;
        if (nextS0 !== undefined) nextS0.subscribe(this);
        if (nextExtra !== undefined) {
          for (let i = 0; i < nextExtra.length; i += 2) (nextExtra[i] as Source).subscribe(this);
        }
      }
    }
  }

  dispose(): void {
    this.scope.dispose();
  }

  unsubscribeAll(): void {
    if (this.source0 !== undefined) {
      this.source0.unsubscribe(this);
      this.source0 = undefined;
    }
    if (this.extra !== undefined) {
      for (let i = 0; i < this.extra.length; i += 2) (this.extra[i] as Source).unsubscribe(this);
      this.extra = undefined;
    }
  }
}

function equalityOf<T>(options?: SignalOptions<T>): (previous: T, next: T) => boolean {
  if (options?.equals === false) return () => false;
  return options?.equals ?? Object.is;
}

export function signal<T>(initial: T, options?: SignalOptions<T>): Signal<T> {
  const node = new SignalNode(initial, equalityOf(options));
  const read = (() => node.read()) as Signal<T>;
  read.set = (value) => node.write(value);
  read.update = (change) => node.write(change(node.value));
  read.peek = () => node.value;
  return read;
}

/** A value derived from signals, recomputed lazily when read after a source changed. */
export function computed<T>(compute: () => T, options?: SignalOptions<T>): Computed<T> {
  const node = new ComputedNode(compute, equalityOf(options));
  const read = (() => node.read()) as Computed<T>;
  read.peek = () => node.peek();
  return read;
}

/**
 * Runs `fn` now and again whenever a value it read changes. Effects, scopes and cleanups created
 * during a run belong to that run and go before the next one or when the owner is disposed. `fn`
 * may return a cleanup.
 */
export function effect(fn: EffectCallback): () => void {
  const node = new EffectNode(fn, currentOwner);
  node.run();
  return () => node.dispose();
}

/** Applies several writes as one change: effects run once, after the outermost batch. */
export function batch<T>(fn: () => T): T {
  batchDepth++;
  try {
    return fn();
  } finally {
    batchDepth--;
    if (batchDepth === 0) flushEffects();
  }
}

function flushEffects(): void {
  if (nextDepth === Infinity) return;
  let failure: unknown;
  flushId++;
  batchDepth++;
  try {
    // Reconcile parents and lists before their descendants read data that may have moved or gone.
    // A write during an effect can queue a shallower effect before the next descendant runs.
    while (nextDepth < pending.length) {
      const queue = pending[nextDepth];
      const node = queue?.effects[queue.next];
      if (!queue || !node) {
        pending[nextDepth++] = undefined;
        continue;
      }
      queue.next++;
      try {
        node.flush();
      } catch (error) {
        failure ??= error;
      }
    }
  } finally {
    pending.length = 0;
    nextDepth = Infinity;
    batchDepth--;
  }
  if (failure !== undefined) throw failure;
}

/** Runs `fn` without subscribing to what it reads. */
export function untrack<T>(fn: () => T): T {
  const previous = isTracking;
  isTracking = false;
  try {
    return fn();
  } finally {
    isTracking = previous;
  }
}

/** Creates a scope that lives until its `dispose` is called, not with the surrounding scope. */
export function root<T>(fn: (dispose: () => void) => T): T {
  const owner = new Owner(null);
  return runWithOwner(owner, () => fn(() => owner.dispose()));
}

/** Creates a child scope of the current one; disposing it leaves the parent running. */
export function scope<T>(fn: (dispose: () => void) => T): T {
  const owner = new Owner(currentOwner);
  return runWithOwner(owner, () => fn(() => owner.dispose()));
}

export function getOwner(): Owner | null {
  return currentOwner;
}

export function runWithOwner<T>(owner: Owner | null, fn: () => T): T {
  const previousOwner = currentOwner;
  const previousTracking = isTracking;
  currentOwner = owner;
  isTracking = false;
  try {
    return fn();
  } finally {
    currentOwner = previousOwner;
    isTracking = previousTracking;
  }
}

/**
 * Runs `fn` in a child scope whose errors, thrown now or later by the effects it creates, go to
 * `handler` instead of up the stack. The handler runs outside the failed scope; it usually
 * disposes what `fn` made and shows something else.
 */
export function catchError<T>(fn: () => T, handler: (error: unknown) => void): T | undefined {
  const owner = new Owner(currentOwner);
  owner.errorHandler = (error) => {
    // An error the handler itself throws belongs to the scopes above this one.
    const parent = owner.parent;
    try {
      untrack(() => runWithOwner(parent, () => handler(error)));
    } catch (failure) {
      if (!handleError(parent, failure)) throw failure;
    }
  };
  try {
    return runWithOwner(owner, fn);
  } catch (error) {
    owner.errorHandler(error);
    return undefined;
  }
}

/** Runs `cleanup` when the current scope is disposed or its effect runs again. */
export function onCleanup(cleanup: Cleanup): void {
  if (currentOwner) currentOwner.addCleanup(cleanup);
}

/** Reads an accessor or returns a plain value as is. */
export function read<T>(value: T | Accessor<T>): T {
  return typeof value === "function" ? (value as Accessor<T>)() : value;
}

/** A value that may be given plainly or as an accessor that is read reactively. */
export type MaybeAccessor<T> = T | Accessor<T>;
