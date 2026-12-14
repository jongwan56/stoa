import type { FileVersion } from "@stoa/agent-protocol/pane-wire";
import { text } from "./i18n/text";

type Target = { cwd: string; path: string };

/** How watches reach the Host: opening one under an ID, which answers with the file's version. */
interface WatchTransport {
  open(target: Target, id: string, answered: (initial: FileVersion) => void): Promise<unknown>;
  close(id: string): Promise<unknown>;
}

interface Watch {
  target: Target;
  changed(version: FileVersion): void;
  /** The ID of its subscription on the current connection. */
  id?: string;
  /** The last version the Host reported. */
  version?: FileVersion;
  settle: { resolve(version: FileVersion): void; reject(cause: unknown): void };
  end(): Promise<void>;
}

/**
 * The files a Pane's client watches on its Host. Each connection subscribes anew under fresh IDs,
 * so an answer for an earlier connection is never taken for a current one; a watch that comes
 * back reports the version the Host now has.
 */
export class FileWatches {
  private readonly watches = new Set<Watch>();
  private readonly byId = new Map<string, Watch>();
  private online = false;
  /** Counts connections lost, so answers from before are told apart. */
  private connection = 0;

  constructor(private readonly transport: WatchTransport) {}

  /**
   * Watches `target` until the subscription is ended or `signal` aborts. Resolves once the Host
   * has answered (waiting for a connection when there is none) with the file's first version.
   */
  async subscribe(
    { signal: cancel, ...target }: Target & { signal?: AbortSignal },
    changed: (version: FileVersion) => void,
  ) {
    cancel?.throwIfAborted();
    let settle!: Watch["settle"];
    const answered = new Promise<FileVersion>((resolve, reject) => {
      settle = { resolve, reject };
    });
    let ending: Promise<void> | undefined;
    const abort = () => void watch.end();
    const watch: Watch = {
      target,
      changed,
      settle,
      end: () => {
        if (!ending) {
          cancel?.removeEventListener("abort", abort);
          ending = this.forget(watch);
        }
        return ending;
      },
    };
    cancel?.addEventListener("abort", abort, { once: true });
    this.watches.add(watch);
    this.start(watch);
    const first = await answered;
    return {
      /** The latest version the Host reported, which may be newer than its first answer. */
      get initial() {
        return watch.version ?? first;
      },
      unsubscribe: watch.end,
    };
  }

  /** A version the Host reported for the subscription `id`. */
  receive(id: string, version: FileVersion) {
    const watch = this.byId.get(id);
    if (!watch) return;
    watch.version = version;
    watch.changed(version);
  }

  connect() {
    this.online = true;
    for (const watch of this.watches) this.start(watch);
  }

  disconnect() {
    this.online = false;
    this.connection++;
    this.byId.clear();
    for (const watch of this.watches) watch.id = undefined;
  }

  async close() {
    await Promise.all([...this.watches].map((watch) => watch.end()));
  }

  private forget(watch: Watch): Promise<void> {
    this.watches.delete(watch);
    watch.settle.reject(new Error(text("common.errors.fileWatchEnded")));
    const id = watch.id;
    if (!id) return Promise.resolve();
    this.byId.delete(id);
    return this.closeOnHost(id);
  }

  private start(watch: Watch) {
    if (!this.online || watch.id) return;
    const id = crypto.randomUUID();
    const round = this.connection;
    this.transport
      .open(watch.target, id, (initial) => {
        if (round !== this.connection) return;
        if (!this.watches.has(watch)) {
          void this.closeOnHost(id);
          return;
        }
        const returning = watch.version !== undefined;
        watch.id = id;
        watch.version = initial;
        this.byId.set(id, watch);
        watch.settle.resolve(initial);
        if (returning) watch.changed(initial);
      })
      .catch((failure: unknown) => {
        if (round !== this.connection || !this.watches.has(watch)) return;
        watch.settle.reject(failure);
        void watch.end();
      });
  }

  private async closeOnHost(id: string) {
    if (this.online) await this.transport.close(id).catch(() => undefined);
  }
}
