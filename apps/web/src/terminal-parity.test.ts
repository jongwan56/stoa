import { Terminal } from "@xterm/headless";
import { describe, expect, it } from "vitest";

import fixtures from "./fixtures/terminal-parity.json";

function bytes(hex: string) {
  return new Uint8Array(hex.match(/../g)?.map((value) => Number.parseInt(value, 16)) ?? []);
}

function write(terminal: Terminal, data: Uint8Array) {
  return new Promise<void>((resolve) => terminal.write(data, resolve));
}

describe("xterm headless parity fixtures", () => {
  for (const fixture of fixtures.cases) {
    it(fixture.name, async () => {
      const terminal = new Terminal({
        allowProposedApi: true,
        rows: fixture.rows,
        cols: fixture.cols,
        scrollback: 100,
      });
      for (const chunk of fixture.chunksHex) await write(terminal, bytes(chunk));
      const buffer = terminal.buffer.active;
      const lines = Array.from({ length: fixture.rows }, (_, row) =>
        buffer.getLine(buffer.baseY + row)?.translateToString(true),
      );
      expect(lines).toEqual(fixture.lines);
      expect([buffer.cursorY, buffer.cursorX]).toEqual(fixture.cursor);
      if (fixture.redCell) {
        const [row, col] = fixture.redCell as [number, number];
        const cell = buffer.getLine(buffer.baseY + row)?.getCell(col);
        expect(cell?.isFgPalette()).toBe(true);
        expect(cell?.getFgColor()).toBe(1);
      }
      const restored = new Terminal({
        allowProposedApi: true,
        rows: fixture.rows,
        cols: fixture.cols,
        scrollback: 100,
      });
      await write(restored, bytes(fixture.stateHex));
      const restoredBuffer = restored.buffer.active;
      expect(
        Array.from({ length: fixture.rows }, (_, row) =>
          restoredBuffer.getLine(restoredBuffer.baseY + row)?.translateToString(true),
        ),
      ).toEqual(fixture.lines);
      expect([restoredBuffer.cursorY, restoredBuffer.cursorX]).toEqual(fixture.cursor);
      restored.dispose();
      terminal.dispose();
    });
  }
});
