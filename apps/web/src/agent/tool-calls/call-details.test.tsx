// @vitest-environment jsdom
import { text } from "@stoa/agent-core/i18n/text";
import type { ToolCallDetail } from "@stoa/agent-protocol/agent-types";
import { expect, test } from "vitest";
import { texts as lineTexts, mountView, settle } from "../test-kit";
import { CallDetails, type CallDetailsProps, RawCopy } from "./call-details";

function show(initial: CallDetailsProps) {
  const { container, props } = mountView(CallDetails, initial);
  return { container, update: (next: CallDetailsProps) => props.set(next) };
}

const shell = (output: string): ToolCallDetail => ({
  type: "shell",
  command: "bun test src/config.test.ts\n",
  output,
});
const outer = (container: HTMLElement) => container.firstElementChild as HTMLElement;

test("a command shows its prompt and output, and keeps its elements while output streams in", () => {
  const { container, update } = show({ detail: shell("") });
  const code = container.querySelector("[data-pmono] > div") as HTMLElement;
  expect(code.textContent).toBe("$ bun test src/config.test.ts");
  expect(code.querySelector("span")?.className).toBe("text-muted-foreground");

  const scroller = outer(container);
  update({ detail: shell("\n\n1 pass\n") });
  expect(outer(container)).toBe(scroller);
  expect(container.querySelector("[data-pmono] > div")).toBe(code);
  expect(code.textContent).toBe("$ bun test src/config.test.ts\n\n1 pass\n");
});

test("details scroll past 300px unless told otherwise, and fill a sheet without a limit", () => {
  const { container, update } = show({ detail: shell("ok") });
  expect(outer(container).style.maxHeight).toBe("300px");
  expect(outer(container).classList.contains("overflow-y-auto")).toBe(true);
  expect(outer(container).classList.contains("gap-2")).toBe(true);

  update({ detail: shell("ok"), maxHeight: 400 });
  expect(outer(container).style.maxHeight).toBe("400px");

  update({ detail: shell("ok"), fill: true });
  expect(outer(container).style.maxHeight).toBe("");
  expect(outer(container).classList.contains("overflow-y-auto")).toBe(false);
  expect(outer(container).classList.contains("flex-1")).toBe(true);
});

test("an edit given as before and after tints removed and added lines and their changed words", () => {
  const { container } = show({
    detail: {
      type: "edit",
      filePath: "notes.unknown-language",
      oldString: "keep\nretries = 3",
      newString: "keep\nretries = 5",
    },
  });
  const rows = [...container.querySelectorAll("[data-pmono] > div")] as HTMLElement[];
  expect(rows.map((row) => row.textContent)).toEqual([" keep", "-retries = 3", "+retries = 5"]);
  expect(rows.map((row) => row.className)).toEqual([
    "py-1 bg-field",
    "py-1 bg-(--diff-removed-surface)",
    "py-1 bg-(--diff-added-surface)",
  ]);
  expect(rows[1]?.querySelector(".bg-destructive\\/35")?.textContent).toBe("3");
  expect(rows[2]?.querySelector(".bg-success\\/40")?.textContent).toBe("5");
  // Kept lines and markers read muted.
  expect(rows[0]?.firstElementChild?.classList.contains("text-muted-foreground")).toBe(true);
});

test("a TypeScript edit takes its syntax colors from the theme's palette", async () => {
  const { container } = show({
    detail: {
      type: "edit",
      filePath: "src/version.ts",
      unifiedDiff: "@@ -1 +1 @@\n-let v = 1;\n+let v = 2;",
    },
  });
  const surface = container.querySelector("[data-pmono]") as HTMLElement;
  const light = surface.style.getPropertyValue("--syntax-keyword");
  expect(light).not.toBe("");
  const keyword = [...surface.querySelectorAll("span")].find((span) => span.textContent === "let");
  expect(keyword?.className).toBe("syn-keyword");
  expect(surface.firstElementChild?.textContent).toBe("@@ -1 +1 @@");

  document.documentElement.classList.add("dark");
  await settle();
  expect(surface.style.getPropertyValue("--syntax-keyword")).not.toBe(light);
});

test("an edit that changed nothing says so", () => {
  const { container } = show({ detail: { type: "edit", filePath: "a.ts", unifiedDiff: "" } });
  expect(container.textContent).toBe(text("diffViewer.empty"));
});

test("a read file is numbered from its first line in an unselectable gutter", () => {
  const content = Array.from({ length: 12 }, (_, line) => `line ${line + 1}`).join("\n");
  const { container } = show({
    detail: { type: "read", filePath: "notes.unknown-language", content, offset: 95 },
  });
  const gutters = lineTexts(container, ".select-none");
  expect(gutters[0]).toBe(" 95 ");
  expect(gutters.at(-1)).toBe("106 ");
  expect(lineTexts(container, ".select-text").slice(0, 2)).toEqual(["line 1", "line 2"]);
});

test("a written file has no gutter, and an empty line stays one line tall", () => {
  const { container } = show({
    detail: { type: "write", filePath: "src/a.ts", content: "const a = 1;\n\nexport { a };" },
  });
  expect(container.querySelector(".select-none")).toBeNull();
  expect(lineTexts(container, ".select-text")).toEqual(["const a = 1;", "​", "export { a };"]);
});

test("a call the Pane has no view for shows its input and output under their titles", () => {
  const { container, update } = show({
    detail: { type: "unknown", input: { id: 12 }, output: "found" },
  });
  const titles = lineTexts(container, ".border-b span");
  expect(titles).toEqual([text("toolCallDetails.input"), text("toolCallDetails.output")]);
  expect(lineTexts(container, "[data-pmono]")).toEqual(['{\n  "id": 12\n}', "found"]);

  update({ detail: { type: "unknown", input: "just words", output: null } });
  expect(container.querySelector(".whitespace-pre-wrap")?.textContent).toBe("just words");
  expect(container.querySelector(".border-b")).toBeNull();
});

test("images a call returned are drawn after its output, and only images", () => {
  const { container } = show({
    detail: {
      type: "unknown",
      input: { full: true },
      output: "Took a screenshot",
      images: [
        { mimeType: "image/png", data: "iVBORw0KGgo=" },
        { mimeType: "text/html", data: "PGI+" },
      ],
    },
  });
  const images = [...container.querySelectorAll("img")];
  expect(images.map((image) => image.getAttribute("src"))).toEqual([
    "data:image/png;base64,iVBORw0KGgo=",
  ]);
  expect(images[0]?.getAttribute("alt")).toBe(text("toolCallDetails.image"));
  expect(lineTexts(container, "[data-pmono]")).toEqual([
    '{\n  "full": true\n}',
    "Took a screenshot",
  ]);
});

test("a search shows what it found, and a fetch the address over what it read", () => {
  const { container, update } = show({
    detail: {
      type: "search",
      query: "TODO",
      content: "src/a.ts:3: TODO",
      filePaths: ["src/a.ts", "src/b.ts"],
    },
  });
  expect(lineTexts(container, "[data-pmono]")).toEqual(["src/a.ts:3: TODO", "src/a.ts\nsrc/b.ts"]);
  update({ detail: { type: "fetch", url: "https://example.com", result: "Example" } });
  expect(lineTexts(container, "[data-pmono]")).toEqual(["https://example.com\n\nExample"]);
});

test("the error follows the details, and without details the call says so or shows placeholders", () => {
  const { container, update } = show({ detail: shell("exit 1"), error: "Command failed" });
  const error = container.querySelector(".text-destructive.uppercase");
  expect(error?.textContent).toBe(text("toolCallDetails.error"));
  expect(container.querySelector("[data-pmono].text-destructive")?.textContent).toBe(
    "Command failed",
  );

  update({ detail: { type: "read", filePath: "a.ts", content: "" } });
  expect(container.textContent).toBe(text("toolCallDetails.empty"));
  update({ detail: undefined, loading: true });
  expect(container.querySelectorAll(".bg-interactive-pressed")).toHaveLength(3);
});

test("a raw copy scrolls inside its frame and says where it was cut short", () => {
  const { container, props } = mountView<{
    text: string;
    truncatedAt?: number;
    maxHeight?: number;
  }>(RawCopy, { text: '{"method":"item/unknown"}' });
  const frame = container.querySelector(".overflow-y-auto") as HTMLElement;
  expect(frame.style.maxHeight).toBe("300px");
  expect(container.querySelector("[data-pmono]")?.textContent).toBe('{"method":"item/unknown"}');
  expect(container.querySelector(".text-meta")).toBeNull();

  props.set({ text: "{", truncatedAt: 65536, maxHeight: 200 });
  expect(frame.style.maxHeight).toBe("200px");
  expect(container.querySelector(".text-meta")?.textContent).toBe(
    text("agentStream.unsupported.truncated", { limit: (65536).toLocaleString() }),
  );
});
