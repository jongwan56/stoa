// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { MEDIA_MAX_BYTES, MEDIA_MEMORY_LIMIT_BYTES, mediaFileInfo } from "../media-file";
import { openPreviewMedia, resetMediaStorageStateForTests } from "./media-preview";
import { previewSession, rememberPreview } from "./preview";

function makeFakeLocks() {
  const held = new Set<string>();
  return {
    held,
    async request<T>(
      name: string,
      options: { ifAvailable?: boolean },
      callback: (lock: unknown | null) => Promise<T> | T,
    ): Promise<T> {
      if (held.has(name)) {
        if (options.ifAvailable) return callback(null);
        throw new Error(`Unexpected blocking lock contention on ${name}`);
      }
      held.add(name);
      try {
        return await callback({ name });
      } finally {
        held.delete(name);
      }
    },
  };
}

function makeFakeOpfs(initialFiles: Record<string, Uint8Array> = {}) {
  const files = new Map<string, Uint8Array>(Object.entries(initialFiles));
  const removed: string[] = [];
  const aborted: string[] = [];

  const dir = {
    async getDirectoryHandle() {
      return dir;
    },
    async getFileHandle(name: string) {
      const chunks: Uint8Array[] = [];
      return {
        async createWritable() {
          return {
            async write(chunk: Uint8Array) {
              chunks.push(new Uint8Array(chunk));
            },
            async close() {
              const total = chunks.reduce((sum, item) => sum + item.byteLength, 0);
              const out = new Uint8Array(total);
              let offset = 0;
              for (const item of chunks) {
                out.set(item, offset);
                offset += item.byteLength;
              }
              files.set(name, out);
            },
            async abort() {
              aborted.push(name);
            },
          };
        },
        async getFile() {
          const bytes = files.get(name) ?? new Uint8Array();
          return new File([bytes as Uint8Array<ArrayBuffer>], name);
        },
      };
    },
    async removeEntry(name: string) {
      removed.push(name);
      files.delete(name);
    },
    async *keys() {
      for (const name of [...files.keys()]) yield name;
    },
  };

  return { dir, files, removed, aborted };
}

function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error("FileReader failed"));
    reader.readAsArrayBuffer(blob);
  });
}

const createdBlobs: Blob[] = [];
const revokedUrls: string[] = [];

beforeEach(() => {
  resetMediaStorageStateForTests();
  createdBlobs.length = 0;
  revokedUrls.length = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
    createdBlobs.push(blob as Blob);
    return `blob:test-${createdBlobs.length}`;
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
    revokedUrls.push(url);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(navigator, "storage", {
    configurable: true,
    value: undefined,
  });
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: undefined,
  });
});

describe("mediaFileInfo", () => {
  test("classifies playable video and audio by extension and MIME", () => {
    expect(mediaFileInfo({ path: "/work/clip.MP4", mimeType: "application/octet-stream" })).toEqual(
      { kind: "video", mimeType: "video/mp4" },
    );
    expect(
      mediaFileInfo({ path: "/work/song.flac", mimeType: "application/octet-stream" }),
    ).toEqual({ kind: "audio", mimeType: "audio/flac" });
    expect(mediaFileInfo({ path: "/work/stream", mimeType: "audio/mpeg" })).toEqual({
      kind: "audio",
      mimeType: "audio/mpeg",
    });
    expect(mediaFileInfo({ path: "/work/movie.mkv", mimeType: "video/x-matroska" })).toBeNull();
  });
});

describe("openPreviewMedia", () => {
  test("streams decrypted chunks in order to OPFS, purges unlocked stale files without deleting another tab's active file", async () => {
    const opfs = makeFakeOpfs({ "stale-old.bin": new Uint8Array([9, 9]) });
    const locks = makeFakeLocks();
    Object.defineProperty(navigator, "storage", {
      configurable: true,
      value: { getDirectory: async () => opfs.dir },
    });
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: locks,
    });

    const source = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const url = "https://stoa.test/api/daemons/h/downloads/s1";
    const session = rememberPreview(url, {
      sessionId: "s1",
      previewKey: "key",
      size: source.byteLength,
      mimeType: "video/mp4",
    });

    const progress: number[] = [];
    // Resolve chunk 1 before chunk 0 to verify ordered writing into OPFS.
    const loadedA = await openPreviewMedia({
      url,
      session,
      mimeType: "video/mp4",
      chunkBytes: 4,
      concurrency: 2,
      onProgress: ({ loadedBytes }) => progress.push(loadedBytes),
      readChunk: async (_u, _s, start, end) => {
        if (start === 0) await new Promise((resolve) => setTimeout(resolve, 15));
        return source.slice(start, end);
      },
    });

    expect(loadedA.storage).toBe("opfs");
    expect(opfs.removed).toContain("stale-old.bin");
    expect(previewSession(url)).toBeUndefined();
    expect(progress.at(-1)).toBe(source.byteLength);
    expect(createdBlobs[0]?.type).toBe("video/mp4");
    expect(await readBlobBytes(createdBlobs[0] as Blob)).toEqual(source);
    const activeNameA = [...opfs.files.keys()][0] as string;
    expect(activeNameA).toBeTruthy();

    // Simulate a second browser tab starting fresh: its stale purge must keep Tab A's locked file.
    resetMediaStorageStateForTests();
    const urlB = "https://stoa.test/api/daemons/h/downloads/s1b";
    const sessionB = rememberPreview(urlB, {
      sessionId: "s1b",
      previewKey: "key",
      size: 4,
      mimeType: "audio/mpeg",
    });
    const loadedB = await openPreviewMedia({
      url: urlB,
      session: sessionB,
      mimeType: "audio/mpeg",
      readChunk: async () => new Uint8Array([7, 7, 7, 7]),
    });
    expect(opfs.files.has(activeNameA)).toBe(true);

    loadedA.release();
    loadedB.release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(revokedUrls).toEqual([loadedA.url, loadedB.url]);
    expect(opfs.files.size).toBe(0);
    expect(locks.held.size).toBe(0);

    // When Web Locks exists but acquisition rejects, do not create an unprotected OPFS file.
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: { request: () => Promise.reject(new Error("locks unavailable")) },
    });
    const urlC = "https://stoa.test/api/daemons/h/downloads/s1c";
    const sessionC = rememberPreview(urlC, {
      sessionId: "s1c",
      previewKey: "key",
      size: 4,
      mimeType: "audio/mpeg",
    });
    const loadedC = await openPreviewMedia({
      url: urlC,
      session: sessionC,
      mimeType: "audio/mpeg",
      readChunk: async () => new Uint8Array([9, 9, 9, 9]),
    });
    expect(loadedC.storage).toBe("memory");
    expect(opfs.files.size).toBe(0);
    loadedC.release();
  });

  test("falls back to an in-memory Blob when OPFS is unavailable, and enforces the memory cap", async () => {
    Object.defineProperty(navigator, "storage", { configurable: true, value: {} });
    const source = new Uint8Array([11, 22, 33, 44, 55]);
    const url = "https://stoa.test/api/daemons/h/downloads/s2";
    const session = rememberPreview(url, {
      sessionId: "s2",
      previewKey: "key",
      size: source.byteLength,
      mimeType: "audio/mpeg",
    });

    const loaded = await openPreviewMedia({
      url,
      session,
      mimeType: "audio/mpeg",
      chunkBytes: 2,
      readChunk: async (_u, _s, start, end) => source.slice(start, end),
    });
    expect(loaded.storage).toBe("memory");
    expect(await readBlobBytes(createdBlobs[0] as Blob)).toEqual(source);
    loaded.release();
    expect(revokedUrls).toEqual([loaded.url]);

    const tooBigWithoutOpfs = rememberPreview(`${url}-big`, {
      sessionId: "s2-big",
      previewKey: "key",
      size: MEDIA_MEMORY_LIMIT_BYTES + 1,
      mimeType: "video/mp4",
    });
    await expect(
      openPreviewMedia({
        url: `${url}-big`,
        session: tooBigWithoutOpfs,
        mimeType: "video/mp4",
      }),
    ).rejects.toThrow();
    expect(previewSession(`${url}-big`)).toBeUndefined();
  });

  test("rejects files over 500 MiB and cleans up OPFS file on abort", async () => {
    const opfs = makeFakeOpfs();
    Object.defineProperty(navigator, "storage", {
      configurable: true,
      value: { getDirectory: async () => opfs.dir },
    });

    const huge = rememberPreview("https://stoa.test/huge", {
      sessionId: "huge",
      previewKey: "key",
      size: MEDIA_MAX_BYTES + 1,
      mimeType: "video/mp4",
    });
    await expect(
      openPreviewMedia({ url: "https://stoa.test/huge", session: huge, mimeType: "video/mp4" }),
    ).rejects.toThrow();

    const controller = new AbortController();
    const session = rememberPreview("https://stoa.test/abort", {
      sessionId: "abort",
      previewKey: "key",
      size: 16,
      mimeType: "video/mp4",
    });
    await expect(
      openPreviewMedia({
        url: "https://stoa.test/abort",
        session,
        mimeType: "video/mp4",
        chunkBytes: 4,
        signal: controller.signal,
        readChunk: async () => {
          controller.abort();
          return new Uint8Array(4);
        },
      }),
    ).rejects.toThrow();
    expect(opfs.aborted).toHaveLength(1);
    expect(opfs.files.size).toBe(0);
  });
});
