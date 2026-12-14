import { type Bytes, concat, ctx, exactLength, u32, u64, utf8, uuid } from "./bytes";
import {
  deriveAesKey,
  deriveBytes,
  gcmOpen,
  gcmSeal,
  importRootKey,
  label,
  openSalted,
  sealSalted,
} from "./crypto";

const streamLimit = 1n << 48n;

export type StreamKeyRef =
  | { kind: "host"; daemonId: string; generation: number }
  | { kind: "share"; keyShareId: string };

export interface StreamContext {
  kind: "terminal" | "agent";
  paneId: string;
  attachmentId: string;
  keyRef: StreamKeyRef;
  clientSalt: Bytes;
  hostSalt: Bytes;
}

export async function shareKey(secret: CryptoKey, keyShareId: string): Promise<CryptoKey> {
  return importRootKey(await deriveBytes(secret, uuid(keyShareId), label("share")));
}

export function streamKey(
  root: CryptoKey,
  stream: StreamContext,
  direction: "up" | "down",
): Promise<CryptoKey> {
  const { keyRef } = stream;
  const ref =
    keyRef.kind === "host"
      ? ctx(utf8("host"), uuid(keyRef.daemonId), u32(keyRef.generation))
      : ctx(utf8("share"), uuid(keyRef.keyShareId));
  return deriveAesKey(
    root,
    concat(exactLength(stream.clientSalt, 16), exactLength(stream.hostSalt, 16)),
    label("stream"),
    utf8(stream.kind),
    utf8(direction),
    uuid(stream.paneId),
    uuid(stream.attachmentId),
    ref,
  );
}

export function agentAad(paneId: string, attachmentId: string, type: string): Bytes {
  return ctx(label("agent-frame"), uuid(paneId), uuid(attachmentId), utf8(type));
}

export function streamSealer(key: CryptoKey) {
  let next = 0n;
  return async (aad: Bytes, plaintext: Bytes): Promise<Bytes> => {
    if (next >= streamLimit) throw new RangeError("E2E stream exhausted");
    const counter = u64(next++);
    return concat(counter, await gcmSeal(key, concat(new Uint8Array(4), counter), aad, plaintext));
  };
}

export function streamOpener(key: CryptoKey) {
  let next = 0n;
  return async (aad: Bytes, frame: Bytes): Promise<Bytes> => {
    try {
      if (
        frame.length < 24 ||
        next >= streamLimit ||
        new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getBigUint64(0) !== next
      ) {
        throw new TypeError("Invalid E2E stream counter");
      }
      const counter = u64(next++);
      return await gcmOpen(key, concat(new Uint8Array(4), counter), aad, frame.subarray(8));
    } catch (error) {
      next = streamLimit;
      throw error;
    }
  };
}

interface RecordContext {
  sessionId: string;
  index: bigint;
  plainSize: bigint;
}

function recordContext(record: RecordContext): Bytes[] {
  return [uuid(record.sessionId), u64(record.index), u64(record.plainSize)];
}

export function sealRecord(
  root: CryptoKey,
  record: RecordContext,
  plaintext: Bytes,
): Promise<Bytes> {
  const fields = recordContext(record);
  return sealSalted(
    (salt) => deriveAesKey(root, salt, label("record"), ...fields),
    ctx(label("record-aad"), ...fields),
    plaintext,
  );
}

export function openRecord(root: CryptoKey, record: RecordContext, sealed: Bytes): Promise<Bytes> {
  const fields = recordContext(record);
  return openSalted(
    (salt) => deriveAesKey(root, salt, label("record"), ...fields),
    ctx(label("record-aad"), ...fields),
    sealed,
  );
}
