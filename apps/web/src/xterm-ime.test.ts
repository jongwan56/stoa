// @vitest-environment jsdom
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import type { Terminal } from "@xterm/xterm";
import { describe, expect, test, vi } from "vitest";

// xterm probes canvas support when the bundle loads; these input tests do not render.
const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);

const require = createRequire(import.meta.url);
type XtermModule = { Terminal: typeof Terminal };
const commonJs = require("@xterm/xterm") as XtermModule;
const esmUrl = new URL("./xterm.mjs", pathToFileURL(require.resolve("@xterm/xterm")));
const esm = (await import(esmUrl.href)) as XtermModule;
canvas.mockRestore();

// Exercise the installed bundles, not a mock or the package's unbundled source.
// Inject WKWebView input events without depending on a native IME or a renderer.
function input(terminal: Terminal, inputType: string, data: string, composed = false) {
  const core = (
    terminal as unknown as {
      _core: { _keyDownSeen: boolean; _inputEvent(event: InputEvent): boolean };
    }
  )._core;
  core._keyDownSeen = true;
  return core._inputEvent(new InputEvent("input", { inputType, data, composed }));
}

for (const [format, module] of [
  ["CommonJS", commonJs],
  ["ESM", esm],
] as const) {
  describe(`${format} xterm WKWebView Hangul input`, () => {
    test("commits complete syllables instead of sending intermediate jamo", () => {
      const terminal = new module.Terminal();
      const sent: string[] = [];
      terminal.onData((data) => sent.push(data));
      try {
        input(terminal, "insertText", "ㅎ");
        input(terminal, "insertReplacementText", "하");
        input(terminal, "insertReplacementText", "한");
        expect(sent).toEqual([]);

        input(terminal, "insertText", "ㄱ", true);
        expect(sent).toEqual(["한"]);
        input(terminal, "insertReplacementText", "그");
        input(terminal, "insertReplacementText", "글");
        input(terminal, "insertText", "!");
        expect(sent).toEqual(["한", "글", "!"]);
      } finally {
        terminal.dispose();
      }
    });

    test("preserves ordinary text and emoji input", () => {
      const terminal = new module.Terminal();
      const sent: string[] = [];
      terminal.onData((data) => sent.push(data));
      try {
        input(terminal, "insertText", "a");
        input(terminal, "insertText", "🙂");
        expect(sent).toEqual(["a", "🙂"]);
      } finally {
        terminal.dispose();
      }
    });

    test("leaves screen reader input handling unchanged", () => {
      const terminal = new module.Terminal({ screenReaderMode: true });
      const sent: string[] = [];
      terminal.onData((data) => sent.push(data));
      try {
        expect(input(terminal, "insertText", "ㅎ")).toBe(false);
        expect(input(terminal, "insertReplacementText", "한")).toBe(false);
        expect(sent).toEqual([]);
      } finally {
        terminal.dispose();
      }
    });
  });
}
