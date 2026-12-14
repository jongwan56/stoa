import {
  decodeTerminalFrame,
  encodeTerminalFrame,
  type RelayAdmissionCode,
  terminalAdmissionError,
  type TerminalFrame,
  TERMINAL_HEADER_LENGTH,
  TERMINAL_INPUT_CHUNK_BYTES,
  TerminalFrameKind,
} from "../terminal-protocol";
import { concat, exactLength, u32 } from "./bytes";
import { randomSalt } from "./crypto";
import { type StreamContext, streamKey, streamOpener, streamSealer } from "./stream";

export interface TerminalHostKey {
  daemonId: string;
  generation: number;
  root: CryptoKey;
}

export class TerminalAdmissionFailure extends Error {
  constructor(readonly code: RelayAdmissionCode) {
    super(code);
  }
}

/** One Terminal attachment handshake. Its queues preserve invocation order across WebCrypto. */
export function terminalStream(host: TerminalHostKey, paneId: string, attachmentId: string) {
  let clientSalt: Uint8Array<ArrayBuffer> | undefined;
  let current:
    | Promise<{
        seal: ReturnType<typeof streamSealer>;
        open: ReturnType<typeof streamOpener>;
      }>
    | undefined;
  let sends = Promise.resolve();
  let receives = Promise.resolve();
  let epoch = 0;

  function reset() {
    epoch++;
    clientSalt = undefined;
    current = undefined;
    sends = Promise.resolve();
    receives = Promise.resolve();
  }

  function matches(frame: TerminalFrame) {
    return frame.paneId === paneId && frame.attachmentId === attachmentId;
  }

  function attach(frame: TerminalFrame) {
    if (!matches(frame) || frame.kind !== TerminalFrameKind.attach || frame.sealed)
      throw new Error("Invalid Terminal stream offer");
    reset();
    clientSalt = randomSalt();
    return encodeTerminalFrame({ ...frame, payload: concat(clientSalt, u32(host.generation)) });
  }

  function open(raw: ArrayBuffer): Promise<ReturnType<typeof decodeTerminalFrame> | undefined> {
    const version = epoch;
    const result = receives.then(async () => {
      if (version !== epoch) return undefined;
      const frame = decodeTerminalFrame(raw);
      if (!matches(frame))
        throw new Error("Terminal stream frame addresses a different attachment");

      if (frame.kind === TerminalFrameKind.attached) {
        if (!clientSalt || frame.sealed || current)
          throw new Error("Unexpected Terminal stream handshake");
        const context: StreamContext = {
          kind: "terminal",
          paneId,
          attachmentId,
          clientSalt,
          hostSalt: exactLength(frame.payload, 16),
          keyRef: { kind: "host", daemonId: host.daemonId, generation: host.generation },
        };
        current = Promise.all([
          streamKey(host.root, context, "up"),
          streamKey(host.root, context, "down"),
        ]).then(([up, down]) => ({ seal: streamSealer(up), open: streamOpener(down) }));
        await current;
      } else {
        const rejection = !current && clientSalt && terminalAdmissionError(frame);
        if (rejection) throw new TerminalAdmissionFailure(rejection);
        if (!current || !frame.sealed) throw new Error("Terminal stream frame must be sealed");
        const keys = await current;
        frame.payload = await keys.open(
          new Uint8Array(raw, 0, TERMINAL_HEADER_LENGTH),
          frame.payload,
        );
      }
      return version === epoch ? frame : undefined;
    });
    receives = result.then(
      () => {},
      () => {
        if (version === epoch) reset();
      },
    );
    return result;
  }

  function send(
    frame: TerminalFrame,
    write: (wire: ArrayBuffer) => void | Promise<void>,
  ): Promise<void> {
    // Never hold Terminal input before an attachment has answered.
    const keys = current;
    if (!keys) return Promise.resolve();
    if (
      !matches(frame) ||
      frame.sealed ||
      frame.kind === TerminalFrameKind.attach ||
      frame.kind === TerminalFrameKind.attached ||
      frame.kind === TerminalFrameKind.routeAuth ||
      (frame.payload?.byteLength ?? 0) > TERMINAL_INPUT_CHUNK_BYTES
    ) {
      return Promise.reject(new Error("Invalid Terminal stream payload"));
    }
    const version = epoch;
    const result = sends.then(async () => {
      if (version !== epoch) return;
      const { seal } = await keys;
      const header = new Uint8Array(
        encodeTerminalFrame({ ...frame, payload: undefined, sealed: true }),
      );
      const payload = await seal(header, new Uint8Array(frame.payload ?? []));
      if (version === epoch) await write(concat(header, payload).buffer);
    });
    sends = result.catch(() => {
      if (version === epoch) reset();
    });
    return result;
  }

  return { attach, open, send, reset };
}
