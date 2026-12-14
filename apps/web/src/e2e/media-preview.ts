import { text } from "../i18n/text";
import {
  MEDIA_CHUNK_BYTES,
  MEDIA_CONCURRENCY,
  MEDIA_MAX_BYTES,
  MEDIA_MEMORY_LIMIT_BYTES,
} from "../media-file";
import { forgetPreview, type PreviewSession, readPreview } from "./preview";

const OPFS_DIR_NAME = "stoa-media-preview";
const OPFS_LOCK_PREFIX = "stoa-media-opfs:";

interface LockManagerLike {
  request<T>(
    name: string,
    options: { ifAvailable?: boolean },
    callback: (lock: unknown | null) => Promise<T> | T,
  ): Promise<T>;
}

function getLockManager(): LockManagerLike | null {
  const locks = (globalThis.navigator as { locks?: LockManagerLike } | undefined)?.locks;
  return typeof locks?.request === "function" ? locks : null;
}

/** Acquires an exclusive cross-tab Web Lock and returns its release callback, or null on failure. */
async function holdOpfsLock(locks: LockManagerLike, name: string): Promise<(() => void) | null> {
  return new Promise<(() => void) | null>((resolve) => {
    let settled = false;
    void locks
      .request(`${OPFS_LOCK_PREFIX}${name}`, {}, async () => {
        await new Promise<void>((release) => {
          settled = true;
          resolve(release);
        });
      })
      .then(() => {
        if (!settled) {
          settled = true;
          resolve(null);
        }
      })
      .catch(() => {
        if (!settled) {
          settled = true;
          resolve(null);
        }
      });
  });
}

export interface MediaLoadProgress {
  loadedBytes: number;
  totalBytes: number;
}

export interface LoadedMediaPreview {
  url: string;
  storage: "opfs" | "memory";
  release(): void;
}

interface MediaSink {
  readonly storage: "opfs" | "memory";
  write(chunk: Uint8Array): Promise<void>;
  finish(mimeType: string): Promise<{ url: string; release(): void }>;
  abort(): Promise<void>;
}

interface WritableLike {
  write(data: Uint8Array<ArrayBuffer> | ArrayBufferView): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

interface FileHandleLike {
  createWritable?: () => Promise<WritableLike>;
  getFile(): Promise<File>;
}

interface DirectoryHandleLike {
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<DirectoryHandleLike>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandleLike>;
  removeEntry(name: string): Promise<void>;
  keys?: () => AsyncIterable<string>;
}

let cleanedStaleOnce = false;

/** Resets per-session OPFS cleanup state (used by unit tests). */
export function resetMediaStorageStateForTests() {
  cleanedStaleOnce = false;
}

async function openOpfsDirectory(): Promise<DirectoryHandleLike | null> {
  const storage = globalThis.navigator?.storage as
    | { getDirectory?: () => Promise<DirectoryHandleLike> }
    | undefined;
  if (typeof storage?.getDirectory !== "function") return null;
  try {
    const root = await storage.getDirectory();
    const dir = await root.getDirectoryHandle(OPFS_DIR_NAME, { create: true });
    if (!cleanedStaleOnce) {
      cleanedStaleOnce = true;
      await purgeStaleEntries(dir);
    }
    return dir;
  } catch {
    return null;
  }
}

/**
 * Removes orphaned OPFS temp files left behind by crashed/closed tabs. Uses non-blocking Web Locks
 * (`ifAvailable: true`) so files currently held by another open tab are never deleted; without Web
 * Locks, skips cross-tab purging altogether.
 */
async function purgeStaleEntries(dir: DirectoryHandleLike) {
  const locks = getLockManager();
  if (!locks || typeof dir.keys !== "function") return;
  try {
    for await (const name of dir.keys()) {
      await locks
        .request(`${OPFS_LOCK_PREFIX}${name}`, { ifAvailable: true }, async (lock) => {
          if (!lock) return;
          await dir.removeEntry(name).catch(() => undefined);
        })
        .catch(() => undefined);
    }
  } catch {
    // Cleanup is best-effort; never block playback if directory enumeration is unavailable.
  }
}

async function tryCreateOpfsSink(): Promise<MediaSink | null> {
  const dir = await openOpfsDirectory();
  if (!dir) return null;
  const name = `media-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`}.bin`;
  const locks = getLockManager();
  let releaseLock: (() => void) | null = null;
  if (locks) {
    releaseLock = await holdOpfsLock(locks, name);
    if (!releaseLock) return null;
  }
  let handle: FileHandleLike;
  let writable: WritableLike;
  try {
    handle = await dir.getFileHandle(name, { create: true });
    if (typeof handle.createWritable !== "function") {
      await dir.removeEntry(name).catch(() => undefined);
      releaseLock?.();
      return null;
    }
    writable = await handle.createWritable();
  } catch {
    await dir.removeEntry(name).catch(() => undefined);
    releaseLock?.();
    return null;
  }

  let closed = false;
  let removed = false;
  const removeFile = () => {
    if (removed) return;
    removed = true;
    void dir
      .removeEntry(name)
      .catch(() => undefined)
      .finally(() => releaseLock?.());
  };

  return {
    storage: "opfs",
    async write(chunk) {
      await writable.write(chunk);
    },
    async finish(mimeType) {
      if (!closed) {
        closed = true;
        await writable.close();
      }
      const file = await handle.getFile();
      // Slicing a disk-backed File attaches the MIME type without copying bytes into RAM.
      const typed = file.slice(0, file.size, mimeType);
      const url = URL.createObjectURL(typed);
      let released = false;
      return {
        url,
        release() {
          if (released) return;
          released = true;
          URL.revokeObjectURL(url);
          removeFile();
        },
      };
    },
    async abort() {
      if (!closed) {
        closed = true;
        await writable.abort().catch(() => undefined);
      }
      removeFile();
    },
  };
}

function createMemorySink(): MediaSink {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  return {
    storage: "memory",
    async write(chunk) {
      chunks.push(chunk as Uint8Array<ArrayBuffer>);
    },
    async finish(mimeType) {
      const blob = new Blob(chunks, { type: mimeType });
      chunks.length = 0;
      const url = URL.createObjectURL(blob);
      let released = false;
      return {
        url,
        release() {
          if (released) return;
          released = true;
          URL.revokeObjectURL(url);
        },
      };
    },
    async abort() {
      chunks.length = 0;
    },
  };
}

function abortError(): Error {
  return new DOMException("Aborted", "AbortError");
}

/**
 * Decrypts a sealed media preview in 2 MiB chunks (up to 2 in flight) directly into an OPFS temp
 * file (or a zero-copy Blob when OPFS is unavailable, capped at 100 MiB) and returns a revocable
 * object URL. Always forgets the preview session once reading ends.
 */
export async function openPreviewMedia(input: {
  url: string;
  session: PreviewSession;
  mimeType: string;
  signal?: AbortSignal;
  onProgress?: (progress: MediaLoadProgress) => void;
  readChunk?: typeof readPreview;
  chunkBytes?: number;
  concurrency?: number;
}): Promise<LoadedMediaPreview> {
  const {
    url,
    session,
    mimeType,
    signal,
    onProgress,
    readChunk = readPreview,
    chunkBytes = MEDIA_CHUNK_BYTES,
    concurrency = MEDIA_CONCURRENCY,
  } = input;

  try {
    if (signal?.aborted) throw abortError();
    if (session.size > MEDIA_MAX_BYTES) {
      throw new Error(text("previews.media.tooLarge"));
    }

    const opfsSink = await tryCreateOpfsSink();
    if (!opfsSink && session.size > MEDIA_MEMORY_LIMIT_BYTES) {
      throw new Error(text("previews.media.storageUnavailable"));
    }
    const sink = opfsSink ?? createMemorySink();

    try {
      const total = session.size;
      const totalChunks = total === 0 ? 0 : Math.ceil(total / chunkBytes);
      const ready = new Map<number, Uint8Array>();
      let nextToFetch = 0;
      let nextToWrite = 0;
      let loadedBytes = 0;
      let writeQueue: Promise<void> = Promise.resolve();
      let failed: unknown = null;
      const waiters = new Set<() => void>();
      const wakeAll = () => {
        for (const wake of [...waiters]) wake();
      };
      const waitForSlot = () =>
        new Promise<void>((resolve) => {
          if (failed || signal?.aborted || nextToFetch - nextToWrite < concurrency) {
            resolve();
            return;
          }
          const wake = () => {
            signal?.removeEventListener("abort", wake);
            waiters.delete(wake);
            resolve();
          };
          waiters.add(wake);
          signal?.addEventListener("abort", wake, { once: true });
        });

      onProgress?.({ loadedBytes: 0, totalBytes: total });

      const drain = () => {
        writeQueue = writeQueue.then(async () => {
          while (!failed && !signal?.aborted && ready.has(nextToWrite)) {
            const chunk = ready.get(nextToWrite) as Uint8Array;
            ready.delete(nextToWrite);
            nextToWrite += 1;
            await sink.write(chunk);
            wakeAll();
          }
        });
        return writeQueue;
      };

      const worker = async () => {
        while (!failed && !signal?.aborted) {
          if (nextToFetch >= totalChunks) return;
          // Bound unread memory to the concurrency window if disk writes lag behind network reads.
          if (nextToFetch - nextToWrite >= concurrency) {
            await waitForSlot();
            continue;
          }
          const index = nextToFetch;
          if (index >= totalChunks) return;
          nextToFetch += 1;
          const start = index * chunkBytes;
          const end = Math.min(total, start + chunkBytes);
          const bytes = await readChunk(url, session, start, end, signal);
          if (signal?.aborted || failed) return;
          ready.set(index, bytes);
          loadedBytes += bytes.byteLength;
          onProgress?.({ loadedBytes, totalBytes: total });
          await drain();
        }
      };

      const workerCount = Math.min(concurrency, Math.max(1, totalChunks));
      const runners = Array.from({ length: workerCount }, () =>
        worker().catch((cause: unknown) => {
          failed ??= cause;
          wakeAll();
        }),
      );
      await Promise.all(runners);
      await writeQueue;
      if (failed) throw failed;
      if (signal?.aborted) throw abortError();

      const { url: objectUrl, release } = await sink.finish(mimeType);
      if (signal?.aborted) {
        release();
        throw abortError();
      }
      return { url: objectUrl, storage: sink.storage, release };
    } catch (cause) {
      await sink.abort();
      throw cause;
    }
  } finally {
    forgetPreview(url);
  }
}
