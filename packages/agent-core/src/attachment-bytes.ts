/**
 * The bytes of the images and files a person attached in this browser, kept in IndexedDB as Blobs
 * under each attachment's id until a sweep finds no draft or preview that still names it.
 */
import type { AttachmentBytes, BytesToKeep } from "@stoa/agent-core/attachments/types";

import { currentDraftOwner, draftStoreName } from "./draft-owner";

/** The database and object store this page keeps attachment bytes in. */
const DATABASE = draftStoreName("stoa-attachment-bytes");
const OBJECT_STORE = "attachments";
/** How drafts name the bytes this store keeps. */
const STORAGE_TYPE = "web-indexeddb";

/** The type bytes are kept as when neither the caller nor a Blob names one. */
const UNTYPED = "image/jpeg";

/** Bytes per `btoa` call: a multiple of 3, so the pieces join into one base64 text. */
const BASE64_PIECE = 24_576;

function connect(): Promise<IDBDatabase> {
  if (!currentDraftOwner()) throw new Error("Attachment owner changed");
  const opening = indexedDB.open(DATABASE, 1);
  opening.onupgradeneeded = () => opening.result.createObjectStore(OBJECT_STORE);
  return new Promise((done, fail) => {
    opening.onsuccess = () => done(opening.result);
    opening.onerror = () => fail(opening.error);
  });
}

/** Runs `step` in one transaction and settles with its request's result once that commits. */
async function inTransaction<Result>(
  mode: IDBTransactionMode,
  step: (objects: IDBObjectStore) => IDBRequest<Result>,
): Promise<Result> {
  const database = await connect();
  try {
    const transaction = database.transaction(OBJECT_STORE, mode);
    const request = step(transaction.objectStore(OBJECT_STORE));
    return await new Promise<Result>((done, fail) => {
      transaction.oncomplete = () => done(request.result);
      transaction.onabort = () =>
        fail(transaction.error ?? new Error("Attachment transaction aborted"));
    });
  } finally {
    database.close();
  }
}

/** The bytes as a Blob of the type the caller named, else the Blob's own, else {@link UNTYPED}. */
function typedBlob({ source, mimeType }: BytesToKeep): Blob {
  const named = mimeType?.trim();
  if (source.kind === "bytes")
    return new Blob([new Uint8Array(source.bytes)], { type: named || UNTYPED });
  const type = named || source.blob.type || UNTYPED;
  return source.blob.type === type ? source.blob : source.blob.slice(0, source.blob.size, type);
}

export async function readAttachment(storageKey: string): Promise<Blob> {
  const found: unknown = await inTransaction("readonly", (objects) => objects.get(storageKey));
  if (found instanceof Blob) return found;
  throw new Error(`Attachment ${storageKey} was not found in this browser`);
}

/** `buffer` as base64, a piece at a time so large files fit the call stack. */
export function bytesToBase64(buffer: ArrayBuffer): string {
  const all = new Uint8Array(buffer);
  let text = "";
  for (let start = 0; start < all.length; start += BASE64_PIECE)
    text += btoa(String.fromCharCode(...all.subarray(start, start + BASE64_PIECE)));
  return text;
}

/** This browser's attachment bytes. */
export const browserAttachmentBytes: AttachmentBytes = {
  storageType: STORAGE_TYPE,

  async keep(bytes) {
    const id = bytes.id ?? `att_${crypto.randomUUID()}`;
    const blob = typedBlob(bytes);
    await inTransaction("readwrite", (objects) => objects.put(blob, id));
    return {
      id,
      mimeType: blob.type,
      storageType: STORAGE_TYPE,
      storageKey: id,
      fileName: bytes.fileName ?? null,
      byteSize: blob.size,
      createdAt: Date.now(),
    };
  },

  base64: async (file) =>
    bytesToBase64(await (await readAttachment(file.storageKey)).arrayBuffer()),

  lendUrl: async (file) => URL.createObjectURL(await readAttachment(file.storageKey)),

  async giveBackUrl(_file, url) {
    URL.revokeObjectURL(url);
  },

  async remove(file) {
    await inTransaction("readwrite", (objects) => objects.delete(file.storageKey));
  },

  async sweep(keep) {
    await inTransaction("readwrite", (objects) => {
      const walk = objects.openKeyCursor();
      walk.onsuccess = () => {
        const at = walk.result;
        if (!at) return;
        if (typeof at.key === "string" && !keep.has(at.key)) objects.delete(at.key);
        at.continue();
      };
      return walk;
    });
  },
};
