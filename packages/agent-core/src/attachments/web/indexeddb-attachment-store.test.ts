import { Buffer, Blob as NodeBlob } from "node:buffer";
import { browserAttachmentBytes, bytesToBase64 } from "@stoa/agent-core/attachment-bytes";
import { afterEach, expect, test, vi } from "vitest";

/** An IndexedDB that holds one object store in `rows` and commits each transaction at once. */
function memoryIndexedDb(rows: Map<IDBValidKey, unknown>) {
  const objects = {
    put(value: unknown, key: IDBValidKey) {
      rows.set(key, value);
      return { result: key };
    },
  };
  const database = {
    close() {},
    transaction() {
      const transaction = { oncomplete: () => {}, objectStore: () => objects };
      queueMicrotask(() => transaction.oncomplete());
      return transaction;
    },
  };
  return {
    open() {
      const opening = { result: database, onsuccess: () => {} };
      queueMicrotask(() => opening.onsuccess());
      return opening;
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

test("bytes kept in this browser are a Blob of their type under the attachment's storage key", async () => {
  const rows = new Map<IDBValidKey, unknown>();
  vi.stubGlobal("Blob", NodeBlob);
  vi.stubGlobal("indexedDB", memoryIndexedDb(rows));
  const bytes = Uint8Array.of(137, 80, 78, 71, 13, 10);

  const kept = await browserAttachmentBytes.keep({
    id: "diagram",
    mimeType: "image/png",
    fileName: "diagram.png",
    source: { kind: "bytes", bytes },
  });

  expect(kept).toMatchObject({
    id: "diagram",
    storageType: "web-indexeddb",
    fileName: "diagram.png",
    byteSize: 6,
  });
  const stored = rows.get(kept.storageKey);
  expect(stored).toBeInstanceOf(NodeBlob);
  const blob = stored as Blob;
  expect(blob.type).toBe("image/png");
  expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
});

test.each([0, 1, 80_012])("%i bytes read as standard base64", (length) => {
  const bytes = Uint8Array.from({ length }, (_, at) => (at * 7) % 256);
  expect(bytesToBase64(bytes.buffer)).toBe(Buffer.from(bytes).toString("base64"));
});
