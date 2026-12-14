import { text } from "../i18n/text";
import { serverFetch } from "../protocol-guard";
import { concat, fromBase64url } from "./bytes";
import { importRootKey } from "./crypto";
import { openRecord } from "./stream";

const plainRecord = 64 * 1024;
const sealedRecord = plainRecord + 32;

export interface PreviewSession {
  sessionId: string;
  previewKey: string;
  size: number;
  mimeType: string;
}

const sessions = new Map<string, PreviewSession>();

export function rememberPreview(url: string, value: unknown) {
  const session = value as PreviewSession;
  if (
    typeof session?.sessionId !== "string" ||
    typeof session.previewKey !== "string" ||
    !Number.isSafeInteger(session.size) ||
    session.size < 0 ||
    typeof session.mimeType !== "string"
  )
    throw new Error(text("keys.preview.unreadable"));
  sessions.set(url, session);
  return session;
}

export function previewSession(url: string) {
  return sessions.get(url);
}

export function forgetPreview(url: string) {
  sessions.delete(url);
}

/** HTTP ranges use ciphertext offsets. The consumer sees the requested plaintext interval. */
export async function readPreview(
  url: string,
  session: PreviewSession,
  start: number,
  end: number,
  signal?: AbortSignal,
) {
  if (
    start < 0 ||
    start > end ||
    end > session.size ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end)
  ) {
    throw new RangeError(text("keys.preview.badRange"));
  }
  if (start === end) return new Uint8Array();
  const first = Math.floor(start / plainRecord);
  const last = Math.floor((end - 1) / plainRecord);
  const lastPlain = Math.min(plainRecord, session.size - last * plainRecord);
  const rangeStart = first * sealedRecord;
  const rangeEnd = last * sealedRecord + lastPlain + 32;
  const response = await serverFetch(url, {
    credentials: "same-origin",
    headers: { Range: `bytes=${rangeStart}-${rangeEnd - 1}` },
    signal,
  });
  const total = session.size + Math.ceil(session.size / plainRecord) * 32;
  if (
    response.status !== 206 ||
    response.headers.get("content-range") !== `bytes ${rangeStart}-${rangeEnd - 1}/${total}`
  )
    throw new Error(text("keys.preview.rangeUnreadable"));
  const wire = new Uint8Array(await response.arrayBuffer());
  if (wire.byteLength !== rangeEnd - rangeStart) throw new Error(text("keys.preview.interrupted"));
  const root = await importRootKey(fromBase64url(session.previewKey));
  const decoded = await Promise.all(
    Array.from({ length: last - first + 1 }, (_, offset) =>
      openRecord(
        root,
        {
          sessionId: session.sessionId,
          index: BigInt(first + offset),
          plainSize: BigInt(session.size),
        },
        wire.subarray(offset * sealedRecord, (offset + 1) * sealedRecord),
      ),
    ),
  );
  const offset = start - first * plainRecord;
  return concat(...decoded).slice(offset, offset + end - start);
}

export async function openPreviewImage(url: string, session: PreviewSession, signal?: AbortSignal) {
  if (!session.mimeType.startsWith("image/")) throw new Error(text("keys.preview.badImage"));
  try {
    return URL.createObjectURL(
      new Blob([await readPreview(url, session, 0, session.size, signal)], {
        type: session.mimeType,
      }),
    );
  } finally {
    forgetPreview(url);
  }
}
