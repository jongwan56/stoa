import { toErrorMessage } from "@stoa/agent-core/request-error";
import type { FileVersion, FileWriteResult } from "@stoa/agent-protocol/pane-wire";
import { type Accessor, batch, signal } from "@stoa/view/reactive";
import { agentText } from "./agent-text";
import {
  FileConflictError,
  FileDeletedError,
  type PaneFile,
  type PaneFileEvent,
} from "./file-access";

type Ready = Extract<FileVersion, { status: "ready" }>;
/** Which version of a file: its size and time, and the Host's revision when it gives one. */
type Version = Pick<Ready, "size" | "modifiedAt" | "revision">;

export type FileTarget = Pick<FileVersion, "cwd" | "path">;
export type FileKind = NonNullable<Ready["kind"]>;

/** A version of the file and what kind of file it is, which picks how the file Pane shows it. */
export type FileStat = Version & Required<Pick<Ready, "status" | "kind" | "mimeType">>;
/** What watching the file reports: a version, or that the file is missing or unreadable. */
export type FileObservation = FileStat | Exclude<FileVersion, Ready>;
export type FileContents = Version & { bytes: Uint8Array };

/** What a file Pane asks of the Host. */
export interface HostFiles {
  /** Follows `target`, reporting each version; resolves with the first once watching. */
  watch(
    target: FileTarget,
    report: (seen: FileObservation) => void,
  ): Promise<{ initial: FileObservation; unsubscribe(): void }>;
  read(target: FileTarget): Promise<FileContents>;
  /** Writes `content` unless the file on disk is no longer `over`. */
  write(target: FileTarget, content: string | Uint8Array, over: Version): Promise<FileWriteResult>;
  /** A URL to `bytes`, until released. */
  previewUrl(
    target: FileTarget,
    bytes: Uint8Array,
    mimeType: string,
  ): Promise<{ url: string; release(): void }>;
}

/** What the Pane knows of its file: still asking, a version, missing, or an error to show. */
export type FileState =
  | { status: "loading" }
  | FileStat
  | { status: "missing" }
  | { status: "failed"; message: string };

const BOM = String.fromCharCode(0xfeff);
const utf8 = new TextDecoder();
const CLOSED = "The file tab was closed.";

/** A version's identity: the Host's revision, or its size and time when it has none. */
const versionKey = (version: Version) =>
  version.revision ?? `${version.size}:${version.modifiedAt}`;

/** Two states that draw the same: an equal version of the same kind, or the same failure. */
function drawSame(before: FileState, after: FileState): boolean {
  if (before.status !== after.status) return false;
  if (before.status === "ready" && after.status === "ready")
    return (
      versionKey(before) === versionKey(after) &&
      before.kind === after.kind &&
      before.mimeType === after.mimeType
    );
  if (before.status === "failed" && after.status === "failed")
    return before.message === after.message;
  return true;
}

/**
 * The file a Pane shows. While observed it follows the Host's reports and tells the Pane's
 * readers when someone else changed or removed the file, once per new version. Writes go one at a
 * time and only over the version the Pane last read or wrote; a forced write takes the latest the
 * Host reported and tries once more if that moved meanwhile. A UTF-8 byte order mark read from the
 * file is written back, and a preview URL is made once per version.
 */
export class FileHandle {
  readonly file: PaneFile;
  private readonly current = signal<FileState>({ status: "loading" }, { equals: drawSame });
  /** The latest version the Host reported, which the file's facts read. */
  private readonly latest = signal<FileStat | null>(null);
  readonly state: Accessor<FileState> = this.current;

  /** The version writes replace: the one last read or written. */
  private base: Version | undefined;
  /** The last version read, written or announced. Restoring an older revision is a change. */
  private known: string | undefined;
  private readonly readers = new Set<(event: PaneFileEvent) => void>();
  private lastReport: FileObservation | undefined;
  private watching: { stop?: () => void } | undefined;
  private queue: Promise<unknown> = Promise.resolve(undefined);
  private writing = false;
  private announcedGone = false;
  private confirming = false;
  private markedBom = false;
  private closed = false;
  private preview: { version: string; url: string; release(): void } | undefined;
  private making: { version: string | undefined; url: Promise<string> } | undefined;

  constructor(
    private readonly host: HostFiles,
    private readonly target: FileTarget,
    path: string,
  ) {
    const name = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
    const dot = name.lastIndexOf(".");
    const latest = this.latest;
    this.file = {
      path,
      name,
      extension: dot === -1 ? "" : name.slice(dot + 1).toLowerCase(),
      get size() {
        return latest()?.size ?? 0;
      },
      get modifiedAt() {
        return latest()?.modifiedAt ?? "";
      },
      get mimeType() {
        return latest()?.mimeType ?? "application/octet-stream";
      },
      bytes: async () => {
        const contents = await this.read();
        this.take(contents);
        return contents.bytes;
      },
      text: async () => {
        const read = await this.readTextVersion();
        read.adopt();
        return read.text;
      },
      textVersion: () => this.readTextVersion(),
      previewUrl: () => this.previewUrl(),
      saveText: (text, options) =>
        this.enqueue(this.markedBom ? BOM + text : text, options?.force === true),
      saveBytes: (bytes, options) => this.enqueue(bytes, options?.force === true),
      onChange: (listener) => {
        this.readers.add(listener);
        return () => this.readers.delete(listener);
      },
    };
  }

  /** Follows the Host's reports while `on`; a Pane off screen stops, and checks again on return. */
  follow(on: boolean) {
    if (this.closed || on === Boolean(this.watching)) return;
    if (on) void this.observe();
    else this.unobserve();
  }

  /** Asks the Host again, as after a failure to watch. */
  retry = () => {
    this.unobserve();
    this.follow(true);
  };

  /** Closes the file: stops watching and releases the preview. */
  dispose() {
    if (this.closed) return;
    this.closed = true;
    this.unobserve();
    this.preview?.release();
    this.preview = undefined;
    this.readers.clear();
  }

  private async observe() {
    const watch: { stop?: () => void } = {};
    this.watching = watch;
    let reported = false;
    try {
      const subscription = await this.host.watch(this.target, (seen) => {
        if (this.watching !== watch) return;
        reported = true;
        this.report(seen);
      });
      if (this.watching !== watch) return subscription.unsubscribe();
      watch.stop = subscription.unsubscribe;
      if (!reported) this.report(subscription.initial);
    } catch (cause) {
      if (this.watching !== watch) return;
      this.watching = undefined;
      this.current.set({ status: "failed", message: toErrorMessage(cause) });
    }
  }

  private unobserve() {
    const watch = this.watching;
    this.watching = undefined;
    watch?.stop?.();
  }

  private report(seen: FileObservation) {
    this.lastReport = seen;
    if (seen.status === "ready") {
      batch(() => {
        this.latest.set(seen);
        if (!this.base) this.take(seen);
        this.current.set(seen);
      });
    } else if (!this.latest.peek()) {
      // Once a version was seen the Pane keeps showing it; a removal is confirmed below.
      this.current.set(
        seen.status === "missing"
          ? { status: "missing" }
          : { status: "failed", message: agentText(seen.errorText, seen.error) },
      );
    }
    this.lookForChanges();
  }

  /** Tells the readers what the last report means, unless the Pane's own write is under way. */
  private lookForChanges() {
    if (this.closed || this.writing) return;
    const report = this.lastReport;
    if (report?.status === "ready") this.announce(report);
    else if (report?.status === "missing" && !this.announcedGone && !this.confirming)
      void this.confirmGone();
  }

  private announce(version: Version) {
    const returned = this.announcedGone;
    this.announcedGone = false;
    const id = versionKey(version);
    if (!returned && this.known === id) return;
    this.known = id;
    this.tell({ type: "changed" });
  }

  /** A missing report is believed only when reading the file fails too. */
  private async confirmGone() {
    this.confirming = true;
    const found = await this.host.read(this.target).catch(() => undefined);
    this.confirming = false;
    if (this.closed || this.writing || this.announcedGone) return;
    if (found) this.announce(found);
    else if (this.lastReport?.status === "missing") {
      this.announcedGone = true;
      this.tell({ type: "deleted" });
    }
  }

  private tell(event: PaneFileEvent) {
    for (const reader of [...this.readers]) reader(event);
  }

  /** Takes `version` as the one writes replace; the file's facts follow it. */
  private take({ size, modifiedAt, revision }: Version) {
    this.base = { size, modifiedAt, revision };
    this.known = versionKey(this.base);
    const latest = this.latest.peek();
    if (latest && versionKey(latest) !== versionKey(this.base)) {
      const next = { ...latest, ...this.base };
      batch(() => {
        this.latest.set(next);
        this.current.set(next);
      });
    }
  }

  private ensureOpen() {
    if (this.closed) throw new Error(CLOSED);
  }

  /** Reads the file once the writes before it are done. */
  private async read(): Promise<FileContents> {
    this.ensureOpen();
    await this.queue;
    this.ensureOpen();
    const contents = await this.host.read(this.target);
    this.ensureOpen();
    return contents;
  }

  private async readTextVersion() {
    const contents = await this.read();
    const [first, second, third] = contents.bytes;
    return {
      text: utf8.decode(contents.bytes),
      adopt: () => {
        this.ensureOpen();
        this.markedBom = first === 0xef && second === 0xbb && third === 0xbf;
        this.take(contents);
      },
    };
  }

  private previewUrl(): Promise<string> {
    if (this.closed) return Promise.reject(new Error(CLOSED));
    const latest = this.latest.peek();
    const version = latest ? versionKey(latest) : undefined;
    if (this.preview && this.preview.version === version) return Promise.resolve(this.preview.url);
    const making = this.making;
    if (making) {
      if (making.version === version) return making.url;
      // A newer version waits for the older one to finish, then makes its own.
      return making.url.then(
        () => this.previewUrl(),
        () => this.previewUrl(),
      );
    }
    const url = this.makePreview().finally(() => {
      if (this.making?.url === url) this.making = undefined;
    });
    this.making = { version, url };
    return url;
  }

  private async makePreview() {
    const contents = await this.read();
    const version = versionKey(contents);
    if (this.preview?.version === version) return this.preview.url;
    const made = await this.host.previewUrl(this.target, contents.bytes, this.file.mimeType);
    if (this.closed) {
      made.release();
      throw new Error(CLOSED);
    }
    this.preview?.release();
    this.preview = { version, url: made.url, release: made.release };
    return made.url;
  }

  private enqueue(content: string | Uint8Array, force: boolean) {
    // Closing stops new requests. Writes accepted before close still drain in order.
    if (this.closed) return Promise.reject(new Error(CLOSED));
    const done = this.queue.then(() => this.write(content, force));
    this.queue = done.catch(() => undefined);
    return done;
  }

  private async write(content: string | Uint8Array, force: boolean) {
    this.writing = true;
    const preceding = this.lastReport;
    try {
      // A forced write goes over the newest version the Host reported, the read one otherwise.
      let over: Version | undefined = force ? (this.latest.peek() ?? this.base) : this.base;
      for (let attempt = 1; ; attempt++) {
        if (!over) throw new FileConflictError();
        const result = await this.host.write(this.target, content, over);
        if (result.status === "written") return this.take(result);
        if (result.status === "error") throw new Error(agentText(result.errorText, result.error));
        const onDisk = result.version;
        if (onDisk.status === "missing") throw new FileDeletedError();
        if (!force || attempt > 1 || onDisk.status !== "ready") throw new FileConflictError();
        over = onDisk;
      }
    } finally {
      this.writing = false;
      if (this.lastReport !== preceding) this.lookForChanges();
    }
  }
}
