export const TERMINAL_NIL_ID = "00000000-0000-0000-0000-000000000000";
const MAGIC = [0x53, 0x54, 0x52, 0x4d] as const;
export const TERMINAL_HEADER_LENGTH = 92;
const TERMINAL_SEALED_FLAG = 1;
const VERSION = 1;
/** `TERMINAL_MAX_PAYLOAD` in crates/protocol/src/terminal.rs. */
const TERMINAL_MAX_PAYLOAD = 64 * 1024;
/**
 * Input payload per frame. The Daemon's WebRTC DataChannel accepts messages up to 64 KiB
 * (its SCTP max-message-size), header included, which is the tightest route's limit.
 */
export const TERMINAL_INPUT_CHUNK_BYTES = 64 * 1024 - TERMINAL_HEADER_LENGTH - 24;

export const TerminalFrameKind = {
  attach: 1,
  attached: 2,
  output: 3,
  input: 4,
  resizeClaim: 5,
  resizeUpdate: 6,
  exit: 7,
  ack: 8,
  error: 9,
  detach: 10,
  snapshotStart: 11,
  snapshotChunk: 12,
  snapshotEnd: 13,
  routeAuth: 15,
} as const;

export const relayAdmissionCodes = {
  1: "key_generation_stale",
  2: "key_rotating",
  3: "keys_missing",
  4: "invalid_attach",
  5: "attachment_unavailable",
} as const;
export type RelayAdmissionCode = (typeof relayAdmissionCodes)[keyof typeof relayAdmissionCodes];

export function terminalAdmissionError(
  frame: ReturnType<typeof decodeTerminalFrame>,
): RelayAdmissionCode | undefined {
  if (
    frame.kind !== TerminalFrameKind.error ||
    frame.sealed ||
    frame.attachmentId === TERMINAL_NIL_ID ||
    frame.payload.length ||
    frame.generationId !== TERMINAL_NIL_ID ||
    frame.operationId !== TERMINAL_NIL_ID ||
    frame.sequence ||
    frame.rows ||
    frame.cols
  )
    return undefined;
  return relayAdmissionCodes[frame.auxiliary as keyof typeof relayAdmissionCodes];
}

export interface TerminalSnapshot {
  rows: number;
  cols: number;
  rawTail: Uint8Array;
  state: Uint8Array;
}

export interface TerminalFrame {
  kind: number;
  sealed?: boolean;
  paneId: string;
  attachmentId?: string;
  generationId?: string;
  operationId?: string;
  sequence?: number;
  auxiliary?: number;
  rows?: number;
  cols?: number;
  payload?: Uint8Array;
}

/**
 * Splits one input into payloads that each fit an input frame, in byte order. Cuts fall on
 * UTF-8 character boundaries, so every frame carries whole characters.
 */
export function terminalInputChunks(
  input: Uint8Array,
  limit = TERMINAL_INPUT_CHUNK_BYTES,
): Uint8Array[] {
  if (input.byteLength <= limit) return [input];
  const chunks: Uint8Array[] = [];
  for (let start = 0; start < input.byteLength; ) {
    const limitEnd = Math.min(start + limit, input.byteLength);
    let end = limitEnd;
    // A cut inside a character moves back to its lead byte, past at most three continuation bytes.
    while (end > start + 1 && end > limitEnd - 3 && isContinuationByte(input[end])) end -= 1;
    // Bytes that are not UTF-8 are cut at the limit.
    if (isContinuationByte(input[end])) end = limitEnd;
    chunks.push(input.subarray(start, end));
    start = end;
  }
  return chunks;
}

function isContinuationByte(byte: number | undefined) {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}

export function encodeTerminalFrame(frame: TerminalFrame): ArrayBuffer {
  const payload = frame.payload ?? new Uint8Array();
  if (payload.byteLength > TERMINAL_MAX_PAYLOAD)
    throw new Error("Terminal frame payload is too large");
  const output = new Uint8Array(TERMINAL_HEADER_LENGTH + payload.byteLength);
  output.set(MAGIC, 0);
  output[4] = VERSION;
  output[5] = frame.kind;
  writeUuid(output, 8, frame.paneId);
  writeUuid(output, 24, frame.attachmentId ?? TERMINAL_NIL_ID);
  writeUuid(output, 40, frame.generationId ?? TERMINAL_NIL_ID);
  writeUuid(output, 56, frame.operationId ?? TERMINAL_NIL_ID);
  const view = new DataView(output.buffer);
  view.setUint16(6, frame.sealed ? TERMINAL_SEALED_FLAG : 0, false);
  view.setBigUint64(72, BigInt(frame.sequence ?? 0), false);
  view.setBigUint64(80, BigInt(frame.auxiliary ?? 0), false);
  view.setUint16(88, frame.rows ?? 0, false);
  view.setUint16(90, frame.cols ?? 0, false);
  output.set(payload, TERMINAL_HEADER_LENGTH);
  return output.buffer;
}

export function decodeTerminalFrame(
  value: ArrayBuffer,
): Required<Omit<TerminalFrame, "payload">> & { payload: Uint8Array<ArrayBuffer> } {
  const input = new Uint8Array(value);
  if (input.byteLength < TERMINAL_HEADER_LENGTH) throw new Error("Terminal frame is too short");
  if (MAGIC.some((byte, index) => input[index] !== byte))
    throw new Error("Terminal frame magic is invalid");
  if (input[4] !== VERSION) throw new Error("Terminal frame version is unsupported");
  const kind = input[5];
  if (kind === undefined) throw new Error("Terminal frame kind is missing");
  const view = new DataView(value);
  const flags = view.getUint16(6, false);
  if (flags & ~TERMINAL_SEALED_FLAG) throw new Error("Terminal frame flags are invalid");
  if (input.byteLength - TERMINAL_HEADER_LENGTH > TERMINAL_MAX_PAYLOAD)
    throw new Error("Terminal frame payload is too large");
  return {
    kind,
    sealed: Boolean(flags & TERMINAL_SEALED_FLAG),
    paneId: readUuid(input, 8),
    attachmentId: readUuid(input, 24),
    generationId: readUuid(input, 40),
    operationId: readUuid(input, 56),
    sequence: Number(view.getBigUint64(72, false)),
    auxiliary: Number(view.getBigUint64(80, false)),
    rows: view.getUint16(88, false),
    cols: view.getUint16(90, false),
    payload: input.slice(TERMINAL_HEADER_LENGTH),
  };
}

export function decodeTerminalSnapshot(input: Uint8Array): TerminalSnapshot {
  if (input.byteLength < 20) throw new Error("Terminal snapshot is too short");
  if (String.fromCharCode(...input.slice(0, 4)) !== "TSNP")
    throw new Error("Terminal snapshot magic is invalid");
  if (input[4] !== 1) throw new Error("Terminal snapshot version is unsupported");
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const rawLength = view.getUint32(12, false);
  const stateLength = view.getUint32(16, false);
  if (20 + rawLength + stateLength !== input.byteLength)
    throw new Error("Terminal snapshot length is invalid");
  return {
    rows: view.getUint16(8, false),
    cols: view.getUint16(10, false),
    rawTail: input.slice(20, 20 + rawLength),
    state: input.slice(20 + rawLength),
  };
}

function writeUuid(output: Uint8Array, offset: number, value: string) {
  const hex = value.replaceAll("-", "");
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw new Error("Terminal frame UUID is invalid");
  for (let index = 0; index < 16; index += 1)
    output[offset + index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
}

function readUuid(input: Uint8Array, offset: number): string {
  const hex = Array.from(input.slice(offset, offset + 16), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
