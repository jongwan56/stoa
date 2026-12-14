import { expect, test } from "vitest";
import {
  decodeTerminalFrame,
  encodeTerminalFrame,
  TERMINAL_HEADER_LENGTH,
  TERMINAL_INPUT_CHUNK_BYTES,
  TerminalFrameKind,
} from "../terminal-protocol";
import { concat } from "./bytes";
import { importRootKey, randomSalt } from "./crypto";
import { type StreamContext, streamKey, streamOpener, streamSealer } from "./stream";
import { terminalStream } from "./terminal-stream";

const daemonId = "00000000-0000-4000-8000-000000000001";
const paneId = "00000000-0000-4000-8000-000000000002";
const attachmentId = "00000000-0000-4000-8000-000000000003";
const frame = { paneId, attachmentId };

test("the Terminal codec orders sealed input and authenticates its full header", async () => {
  const generation = 7;
  const root = await importRootKey(new Uint8Array(32));
  const terminal = terminalStream({ daemonId, generation, root }, paneId, attachmentId);
  const wires: ArrayBuffer[] = [];
  const write = (wire: ArrayBuffer) => {
    wires.push(wire);
  };
  const input = { ...frame, kind: TerminalFrameKind.input };
  await terminal.send(input, write);
  expect(wires).toEqual([]);

  const offer = decodeTerminalFrame(terminal.attach({ ...frame, kind: TerminalFrameKind.attach }));
  expect(offer.payload).toHaveLength(20);
  expect(new DataView(offer.payload.buffer).getUint32(16)).toBe(generation);
  const hostSalt = randomSalt();
  const context: StreamContext = {
    ...frame,
    kind: "terminal",
    keyRef: { kind: "host", daemonId, generation },
    clientSalt: offer.payload.slice(0, 16),
    hostSalt,
  };
  await terminal.open(
    encodeTerminalFrame({ ...frame, kind: TerminalFrameKind.attached, payload: hostSalt }),
  );
  const plaintext = new Uint8Array(TERMINAL_INPUT_CHUNK_BYTES).fill(23);
  await Promise.all([
    terminal.send({ ...input, sequence: 1, payload: plaintext }, write),
    terminal.send({ ...input, sequence: 2 }, write),
  ]);
  expect(wires.map((wire) => decodeTerminalFrame(wire).sequence)).toEqual([1, 2]);
  expect(wires[0]?.byteLength).toBe(65_536);
  const hostOpen = streamOpener(await streamKey(root, context, "up"));
  for (const [index, bytes] of wires.entries()) {
    const payload = await hostOpen(
      new Uint8Array(bytes, 0, TERMINAL_HEADER_LENGTH),
      decodeTerminalFrame(bytes).payload,
    );
    expect(payload).toEqual(index === 0 ? plaintext : new Uint8Array());
  }

  const hostSeal = streamSealer(await streamKey(root, context, "down"));
  const output = (sequence: number) =>
    new Uint8Array(
      encodeTerminalFrame({ ...frame, kind: TerminalFrameKind.output, sequence, sealed: true }),
    );
  const header = output(1);
  const sealed = await hostSeal(header, new Uint8Array([12, 13]));
  expect((await terminal.open(concat(header, sealed).buffer))?.payload).toEqual(
    new Uint8Array([12, 13]),
  );
  const tampered = concat(output(3), await hostSeal(output(2), new Uint8Array()));
  await expect(terminal.open(tampered.buffer)).rejects.toThrow();
  await terminal.send(input, write);
  expect(wires).toHaveLength(2);
});

test("retrying a Terminal offer replaces its salt and rejects unsealed output", async () => {
  const root = await importRootKey(new Uint8Array(32));
  const terminal = terminalStream({ daemonId, generation: 1, root }, paneId, attachmentId);
  const attach = { ...frame, kind: TerminalFrameKind.attach };
  const first = terminal.attach(attach);
  const retry = terminal.attach(attach);
  expect(decodeTerminalFrame(first).payload).not.toEqual(decodeTerminalFrame(retry).payload);
  await terminal.open(
    encodeTerminalFrame({
      ...frame,
      kind: TerminalFrameKind.attached,
      payload: randomSalt(),
    }),
  );
  await expect(
    terminal.open(
      encodeTerminalFrame({
        ...frame,
        kind: TerminalFrameKind.output,
      }),
    ),
  ).rejects.toThrow("must be sealed");
});
