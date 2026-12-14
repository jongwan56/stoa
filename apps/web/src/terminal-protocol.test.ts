import { describe, expect, it } from "vitest";

import {
  decodeTerminalFrame,
  decodeTerminalSnapshot,
  encodeTerminalFrame,
  TERMINAL_INPUT_CHUNK_BYTES,
  TERMINAL_NIL_ID,
  TerminalFrameKind,
  terminalInputChunks,
} from "./terminal-protocol";

describe("terminal input chunks", () => {
  const strict = new TextDecoder("utf-8", { fatal: true });
  const joined = (chunks: Uint8Array[]) => {
    const output = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
    let offset = 0;
    for (const chunk of chunks) {
      output.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return output;
  };

  it("keeps an input that fits one frame whole", () => {
    const input = new TextEncoder().encode("ls -al\r");
    expect(terminalInputChunks(input)).toEqual([input]);
  });

  it("splits a large paste into whole-character frames that fit one 64 KiB message", () => {
    // ASCII, 3-byte Hangul and 4-byte emoji make the limit fall inside characters.
    const text = `${"a".repeat(TERMINAL_INPUT_CHUNK_BYTES - 1)}한${"🙂".repeat(40_000)}\n끝`;
    const input = new TextEncoder().encode(text);
    const chunks = terminalInputChunks(input);
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(chunk.byteLength).toBeLessThanOrEqual(TERMINAL_INPUT_CHUNK_BYTES);
      expect(() => strict.decode(chunk)).not.toThrow();
      expect(
        encodeTerminalFrame({ kind: 4, paneId: TERMINAL_NIL_ID, payload: chunk }).byteLength,
      ).toBeLessThanOrEqual(64 * 1024);
    }
    expect(chunks[0]?.byteLength).toBe(TERMINAL_INPUT_CHUNK_BYTES - 1);
    expect(strict.decode(joined(chunks))).toBe(text);
  });

  it("cuts bytes that are not UTF-8 at the limit", () => {
    const input = new Uint8Array(10).fill(0x80);
    expect(terminalInputChunks(input, 4).map((chunk) => chunk.byteLength)).toEqual([4, 4, 2]);
    expect(joined(terminalInputChunks(input, 4))).toEqual(input);
  });
});

describe("terminal binary protocol", () => {
  it("round trips binary payload and metadata", () => {
    const paneId = "018f292e-1e7c-7a90-bf44-123456789abc";
    const attachmentId = "018f292e-1e7c-7a90-bf44-123456789abd";
    const frame = decodeTerminalFrame(
      encodeTerminalFrame({
        kind: TerminalFrameKind.output,
        paneId,
        attachmentId,
        sequence: 42,
        rows: 24,
        cols: 80,
        payload: new Uint8Array([0, 255, 10]),
      }),
    );
    expect(frame).toMatchObject({ paneId, attachmentId, sequence: 42, rows: 24, cols: 80 });
    expect(frame.generationId).toBe(TERMINAL_NIL_ID);
    expect([...frame.payload]).toEqual([0, 255, 10]);
  });

  it("decodes a chunk-assembled terminal snapshot", () => {
    const input = new Uint8Array(27);
    input.set(new TextEncoder().encode("TSNP"));
    input[4] = 1;
    const view = new DataView(input.buffer);
    view.setUint16(8, 24, false);
    view.setUint16(10, 80, false);
    view.setUint32(12, 3, false);
    view.setUint32(16, 4, false);
    input.set([1, 2, 3], 20);
    input.set([4, 5, 6, 7], 23);
    expect(decodeTerminalSnapshot(input)).toEqual({
      rows: 24,
      cols: 80,
      rawTail: new Uint8Array([1, 2, 3]),
      state: new Uint8Array([4, 5, 6, 7]),
    });
  });

  it("treats the retired checkpoint flag as reserved", () => {
    const input = new Uint8Array(20);
    input.set(new TextEncoder().encode("TSNP"));
    input[4] = 1;
    input[5] = 1;
    const view = new DataView(input.buffer);
    view.setUint16(8, 24, false);
    view.setUint16(10, 80, false);
    expect(decodeTerminalSnapshot(input)).toEqual({
      rows: 24,
      cols: 80,
      rawTail: new Uint8Array(),
      state: new Uint8Array(),
    });
  });
});
