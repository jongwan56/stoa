import { describe, expect, test } from "vitest";
import { createStreamingHighlighter, highlightCode } from "./highlighter.js";
import { loadLanguageForFile } from "./parsers.js";

describe("createStreamingHighlighter", () => {
  test("matches full highlightCode across incremental appends and reuses prefix line objects", () => {
    const streamer = createStreamingHighlighter();
    let code = "";
    let previous: ReturnType<typeof streamer.highlight> | null = null;
    let reusedAnyPrefix = false;

    for (let n = 0; n < 120; n++) {
      code += `const value${String(n).padStart(4, "0")} = add(${n}, ${n + 1});\n`;
      const lines = streamer.highlight(code, "source.js");
      if (previous && lines[0] === previous[0]) reusedAnyPrefix = true;
      previous = lines;
    }

    expect(reusedAnyPrefix).toBe(true);
    expect(previous).toEqual(highlightCode(code, "source.js"));
    streamer.reset();
  });

  test("handles multiline comments, template literals, mid-line chunks, and edits identically to highlightCode", () => {
    const scenarios = [
      [
        "const a = 1;\n",
        "/* open comment\n",
        "const b = 2;\n",
        "still comment */\n",
        "const c = 3;\n",
      ],
      ["const x = `hello\n", "world ${1 +\n", "2} end`;\n", "const y = x;\n"],
      ["con", "st ", "val", " = ", "add(1, ", "2);\nfunction f() {\n  return val;\n}\n"],
    ];

    for (const chunks of scenarios) {
      const streamer = createStreamingHighlighter();
      let code = "";
      for (const chunk of chunks) {
        code += chunk;
        expect(streamer.highlight(code, "source.js")).toEqual(highlightCode(code, "source.js"));
      }
      // Replacing text (non-append) falls back cleanly.
      const replaced = "export const replaced = true;\n";
      expect(streamer.highlight(replaced, "source.js")).toEqual(
        highlightCode(replaced, "source.js"),
      );
      streamer.reset();
    }
  });

  test("matches full highlightCode for StreamLanguage grammars", async () => {
    await loadLanguageForFile("source.sh");
    const streamer = createStreamingHighlighter();
    let code = "";
    for (let n = 0; n < 40; n++) {
      code += `value_${n}=$(add ${n} ${n + 1})\n`;
      expect(streamer.highlight(code, "source.sh")).toEqual(highlightCode(code, "source.sh"));
    }
    streamer.reset();
  });

  test("matches full highlightCode for nested overlays and long balanced trees", async () => {
    await loadLanguageForFile("index.html");
    const html = `<!doctype html>\n<html><head><style>body { color: red; }</style></head><body><script>const x = 1;\nfunction f() { return \`hi ${"$"}{x}\`; }</script><div class="a">ok</div></body></html>\n`;
    const htmlStreamer = createStreamingHighlighter();
    let acc = "";
    for (let i = 0; i < html.length; i += 11) {
      acc += html.slice(i, i + 11);
      expect(htmlStreamer.highlight(acc, "index.html")).toEqual(highlightCode(acc, "index.html"));
    }
    htmlStreamer.reset();

    const tsStreamer = createStreamingHighlighter();
    let ts = "";
    for (let n = 0; n < 360; n++) {
      ts += `export const value${String(n).padStart(4, "0")} = compute(${n}, "item-${n}");\n`;
      if (n === 359 || n % 45 === 0) {
        expect(tsStreamer.highlight(ts, "example.ts")).toEqual(highlightCode(ts, "example.ts"));
      } else {
        tsStreamer.highlight(ts, "example.ts");
      }
    }
    tsStreamer.reset();
  });
});
