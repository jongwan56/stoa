import type * as Handle from "@stoa/agent-core/file-handle";
import type { AgentText } from "@stoa/agent-protocol/agent-types";
import type { FileWriteResult } from "@stoa/agent-protocol/pane-wire";

const encode = (content: string | Uint8Array) =>
  typeof content === "string" ? new TextEncoder().encode(content) : content.slice();

/**
 * A Host's disk for file Pane tests: files by path, each write a new revision, watchers told of
 * every change before a write's answer returns, and writes refused when the expected revision is
 * not the one on disk.
 */
export class HostDisk implements Handle.HostFiles {
  /** What each accepted write wrote: its text, or `bytes:<length>`. */
  readonly written: string[] = [];
  readonly urls: { made: string[]; released: string[] } = { made: [], released: [] };
  private readonly stored = new Map<string, { bytes: Uint8Array; revision: number }>();
  private readonly watchers = new Map<string, Set<(seen: Handle.FileObservation) => void>>();
  private revision = 0;
  private refusal: Extract<FileWriteResult, { status: "error" }> | undefined;

  /** Someone else writes `content` to `path`. */
  put(path: string, content: string | Uint8Array) {
    const version = { bytes: encode(content), revision: ++this.revision };
    const restore = () => {
      this.stored.set(path, version);
      this.tell(path);
    };
    restore();
    return restore;
  }

  /** Someone else removes `path`. */
  remove(path: string) {
    this.stored.delete(path);
    this.tell(path);
  }

  /** The text at `path` byte for byte (a byte order mark included), or null when missing. */
  text(path: string): string | null {
    const bytes = this.stored.get(path)?.bytes;
    return bytes ? new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes) : null;
  }

  /** The next write fails with `error`, in the Host's words or as a kind the App says. */
  refuseNextSave(error: string, errorText?: AgentText) {
    this.refusal = { status: "error", error, ...(errorText ? { errorText } : {}) };
  }

  watching(): number {
    let count = 0;
    for (const watchers of this.watchers.values()) count += watchers.size;
    return count;
  }

  async watch({ path }: Handle.FileTarget, report: (seen: Handle.FileObservation) => void) {
    const watchers = this.watchers.get(path) ?? new Set();
    this.watchers.set(path, watchers);
    const watcher = (seen: Handle.FileObservation) => report(seen);
    watchers.add(watcher);
    return { initial: this.stat(path), unsubscribe: () => void watchers.delete(watcher) };
  }

  async read({ path }: Handle.FileTarget): Promise<Handle.FileContents> {
    const found = this.stored.get(path);
    if (!found) throw new Error("ENOENT: no such file");
    return { ...this.version(found), bytes: found.bytes.slice() };
  }

  async write(
    { cwd, path }: Handle.FileTarget,
    content: string | Uint8Array,
    over: { revision?: string },
  ): Promise<FileWriteResult> {
    const refusal = this.refusal;
    this.refusal = undefined;
    if (refusal) return refusal;
    const onDisk = this.stored.get(path);
    if (!onDisk || `${onDisk.revision}` !== over.revision)
      return { status: "conflict", version: { ...this.stat(path), cwd, path } };
    this.written.push(typeof content === "string" ? content : `bytes:${content.byteLength}`);
    this.put(path, content);
    const saved = this.stored.get(path);
    if (!saved) throw new Error("unreachable");
    return { status: "written", ...this.version(saved) };
  }

  async previewUrl() {
    const url = `blob:disk/${this.urls.made.length + 1}`;
    this.urls.made.push(url);
    return { url, release: () => void this.urls.released.push(url) };
  }

  private version(file: { bytes: Uint8Array; revision: number }) {
    return {
      size: file.bytes.length,
      revision: `${file.revision}`,
      modifiedAt: new Date(Date.UTC(2026, 10, 22, 0, 0, file.revision)).toISOString(),
    };
  }

  private stat(path: string): Handle.FileObservation {
    const found = this.stored.get(path);
    if (found)
      return { status: "ready", kind: "text", mimeType: "text/plain", ...this.version(found) };
    return { status: "missing", cwd: "/", path };
  }

  private tell(path: string) {
    const observation = this.stat(path);
    for (const watcher of this.watchers.get(path) ?? []) watcher(observation);
  }
}
