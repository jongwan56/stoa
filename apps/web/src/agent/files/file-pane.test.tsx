// @vitest-environment jsdom
import { EditorView } from "@codemirror/view";
import { type CodeMirrorV, getCM, Vim } from "@replit/codemirror-vim";
import type { HostFile } from "@stoa/agent-core/client";
import { appSettings } from "@stoa/agent-core/pane-settings";
import type { Toaster } from "@stoa/agent-core/toast";
import type { FileVersion } from "@stoa/agent-protocol/pane-wire";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { unsavedFileWrites } from "../panels/pending-file-writes";
import { clientFixture, mountView, paneModel, settle } from "../test-kit";
import { FilePane, type FilePaneProps } from "./file-pane";

vi.mock("@stoa/agent-core/constants/layout", async (original) => ({
  ...(await original<object>()),
  isNarrowWindow: () => false,
}));

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  if (!Range.prototype.getClientRects) {
    Range.prototype.getClientRects = () =>
      ({ length: 0, item: () => null }) as unknown as DOMRectList;
  }
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});

type Format = { kind: HostFile["kind"]; mime: string };
const TEXT: Format = { kind: "text", mime: "text/typescript" };
const KINDS: Record<string, Format> = {
  ts: { kind: "text", mime: "text/typescript" },
  md: { kind: "text", mime: "text/markdown" },
  csv: { kind: "text", mime: "text/csv" },
  tsv: { kind: "text", mime: "text/tab-separated-values" },
  bin: { kind: "binary", mime: "application/octet-stream" },
  pdf: { kind: "binary", mime: "application/pdf" },
};

/** A Host holding `files` in `/work`, which watches them and saves over the version it holds. */
function host(files: Record<string, string>) {
  let revision = 0;
  const disk = new Map(
    Object.entries(files).map(([path, text]) => [path, { text, revision: ++revision }]),
  );
  const watchers = new Map<string, (version: FileVersion) => void>();
  const subscribed: string[] = [];
  const format = (path: string): Format => KINDS[path.split(".").at(-1) ?? ""] ?? TEXT;
  const version = (path: string): FileVersion => {
    const file = disk.get(path);
    if (!file) return { status: "missing", cwd: "/work", path };
    const { kind, mime } = format(path);
    return {
      status: "ready",
      cwd: "/work",
      path,
      size: new TextEncoder().encode(file.text).length,
      modifiedAt: `2026-11-22T00:00:0${file.revision}.000Z`,
      revision: String(file.revision),
      kind,
      mimeType: mime,
    };
  };
  const client = clientFixture({
    readFile: async (_cwd: string, path: string) => {
      const file = disk.get(path);
      if (!file) throw new Error("ENOENT");
      const {
        size,
        modifiedAt,
        revision: stamp,
      } = version(path) as { size: number } & FileVersion & {
          modifiedAt: string;
          revision: string;
        };
      return {
        path,
        bytes: new TextEncoder().encode(file.text),
        size,
        modifiedAt,
        revision: stamp,
        ...format(path),
      };
    },
    subscribeFile: async ({ path }: { path: string }, changed: (version: FileVersion) => void) => {
      subscribed.push(path);
      watchers.set(path, changed);
      return { initial: version(path), unsubscribe: async () => {} };
    },
    writeFile: async (request: { path: string; content: string; expectedRevision?: string }) => {
      const file = disk.get(request.path);
      if (!file) return { status: "conflict" as const, version: version(request.path) };
      if (String(file.revision) !== request.expectedRevision)
        return { status: "conflict" as const, version: version(request.path) };
      disk.set(request.path, { text: request.content, revision: ++revision });
      watchers.get(request.path)?.(version(request.path));
      const written = version(request.path) as Extract<FileVersion, { status: "ready" }>;
      return {
        status: "written" as const,
        size: written.size,
        modifiedAt: written.modifiedAt,
        revision: written.revision,
      };
    },
  } as never);
  return {
    client,
    subscribed,
    text: (path: string) => disk.get(path)?.text,
    /** Someone else writes or removes `path`. */
    change(path: string, text: string | null) {
      if (text === null) disk.delete(path);
      else disk.set(path, { text, revision: ++revision });
      watchers.get(path)?.(version(path));
    },
  };
}

const toast: Toaster = { show: vi.fn(), error: vi.fn() } as unknown as Toaster;

function open(
  files: Record<string, string>,
  path: string,
  options: Partial<FilePaneProps> & { connected?: boolean } = {},
) {
  const disk = host(files);
  const model = paneModel({
    client: options.connected === false ? null : disk.client,
    features: { workspaceFileEditing: true, fileByteWrites: true },
  });
  const view = mountView(FilePane, {
    model,
    toast,
    serverId: "stoa:file-pane",
    workspaceId: "file-pane",
    tabId: "file-pane",
    workspaceRoot: "/work",
    location: { path },
    interactive: true,
    openFile: vi.fn(),
    ...options,
  });
  return { ...disk, ...view, model };
}

const editorOf = (root: HTMLElement) => {
  const content = root.querySelector(".cm-content");
  return content ? EditorView.findFromDOM(content as HTMLElement) : null;
};

describe("a text file", () => {
  test("its toolbar gives the size, the lines and the cursor, which follows the caret", async () => {
    const { container } = open({ "src/a.ts": "const a = 1;\nconst b = 2;\n" }, "src/a.ts");
    await settle();
    const bar = container.querySelector('[data-testid="file-panel-bar"]');
    expect(bar?.textContent).toContain("26 B");
    expect(bar?.textContent).toContain("3 라인");
    expect(bar?.textContent).toContain("줄 1, 열 1");
    expect(container.querySelector('[aria-label="src/a.ts 소스 편집기"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="file-preview-mode"]')).toBeNull();
    editorOf(container)?.dispatch({ selection: { anchor: 18 } });
    expect(bar?.textContent).toContain("줄 2, 열 6");
  });

  test("a file growing past the editing limit keeps unsaved text and the close guard", async () => {
    const { container, change } = open({ "a.ts": "x" }, "a.ts");
    await settle();
    const editor = editorOf(container);
    editor?.dispatch({ changes: { from: 1, insert: "y" } });
    change("a.ts", "z".repeat(1024 * 1024 + 1));
    await settle();
    expect(editorOf(container)).toBe(editor);
    expect(editor?.state.doc.toString()).toBe("xy");
    expect(container.querySelector('[data-testid="file-conflict-alert"]')).not.toBeNull();
    const guard = unsavedFileWrites({
      serverId: "stoa:file-pane",
      workspaceId: "file-pane",
      tabId: "file-pane",
    });
    await expect(guard?.save()).resolves.toBe(false);
  });

  test("edits stay unsaved until the Save button or Mod+S is used", async () => {
    const { container, text } = open({ "a.ts": "x\n" }, "a.ts");
    await settle();
    const saveButton = () =>
      container.querySelector<HTMLButtonElement>('[data-testid="file-save-button"]');
    expect(saveButton()?.disabled).toBe(true);

    const editor = editorOf(container);
    editor?.dispatch({ changes: { from: 1, insert: "y" } });
    await settle();
    expect(text("a.ts")).toBe("x\n");
    expect(saveButton()?.disabled).toBe(false);
    expect(container.querySelector('[aria-label="저장되지 않은 변경사항"]')).not.toBeNull();

    saveButton()?.click();
    await settle();
    expect(text("a.ts")).toBe("xy\n");
    expect(saveButton()?.disabled).toBe(true);
    expect(container.querySelector('[aria-label="저장되지 않은 변경사항"]')).toBeNull();

    editor?.dispatch({ changes: { from: 2, insert: "z" } });
    await settle();
    expect(text("a.ts")).toBe("xy\n");
    const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ㄴ",
        code: "KeyS",
        metaKey: isMac,
        ctrlKey: !isMac,
        bubbles: true,
        cancelable: true,
      }),
    );
    await settle();
    expect(text("a.ts")).toBe("xyz\n");
    expect(saveButton()?.disabled).toBe(true);
  });

  test("Vim ex commands :w, :q, :q!, :wq and :x save and close the Pane", async () => {
    const settings = appSettings();
    const previousVim = settings.settings().vimKeybindings;
    await settings.update({ vimKeybindings: true });
    try {
      const closePane = vi.fn();
      const { container, text, change } = open({ "a.ts": "hello\n" }, "a.ts", { closePane });
      await settle();
      const view = editorOf(container);
      const cm = view ? (getCM(view) as CodeMirrorV | null) : null;
      expect(cm).not.toBeNull();
      if (!cm) return;

      // :q on clean buffer closes directly
      Vim.handleEx(cm, "q");
      expect(closePane).toHaveBeenCalledWith({ discard: false });
      closePane.mockClear();

      // Edit without saving: :q warns and stays open
      view?.dispatch({ changes: { from: 5, insert: " world" } });
      await settle();
      Vim.handleEx(cm, "q");
      expect(closePane).not.toHaveBeenCalled();
      expect(container.textContent).toContain(":q!");

      // :w writes the file without closing
      Vim.handleEx(cm, "w");
      await settle();
      expect(text("a.ts")).toBe("hello world\n");
      expect(closePane).not.toHaveBeenCalled();

      // :wq saves dirty edits and closes
      view?.dispatch({ changes: { from: 11, insert: "!" } });
      await settle();
      Vim.handleEx(cm, "wq");
      await settle();
      expect(text("a.ts")).toBe("hello world!\n");
      expect(closePane).toHaveBeenCalledWith(undefined);
      closePane.mockClear();

      // :x closes clean buffer without extra write, and saves+closes dirty buffer
      Vim.handleEx(cm, "x");
      await settle();
      expect(closePane).toHaveBeenCalledWith(undefined);
      closePane.mockClear();

      // :q! discards unsaved edits and closes immediately
      view?.dispatch({ changes: { from: 12, insert: "?" } });
      await settle();
      Vim.handleEx(cm, "q!");
      expect(closePane).toHaveBeenCalledWith({ discard: true });
      expect(text("a.ts")).toBe("hello world!\n");
      closePane.mockClear();

      // :wq does not close when disk changed (conflict)
      change("a.ts", "other\n");
      await settle();
      Vim.handleEx(cm, "wq");
      await settle();
      expect(closePane).not.toHaveBeenCalled();
    } finally {
      await settings.update({ vimKeybindings: previousVim });
    }
  });

  test("a change on disk under an edit offers overwrite and reload; a removal keeps the text", async () => {
    const { container, change, text } = open({ "a.ts": "x\n" }, "a.ts");
    await settle();
    editorOf(container)?.dispatch({ changes: { from: 1, insert: "y" } });
    change("a.ts", "z\n");
    await settle();
    const band = () => container.querySelector('[data-testid="file-conflict-alert"]');
    expect(band()?.textContent).toContain("디스크에서 변경됨");
    const overwrite = [...(band()?.querySelectorAll("button") ?? [])].find(
      (button) => button.textContent === "덮어쓰기",
    );
    overwrite?.click();
    await settle();
    expect(text("a.ts")).toBe("xy\n");
    expect(band()).toBeNull();

    editorOf(container)?.dispatch({ changes: { from: 2, insert: "!" } });
    change("a.ts", null);
    await settle();
    expect(band()?.textContent).toContain("디스크에서 파일이 삭제되었습니다");
    expect(band()?.querySelectorAll("button")).toHaveLength(0);
    expect(editorOf(container)?.state.doc.toString()).toBe("xy!\n");
  });
});

describe("a Markdown file", () => {
  const notes = "---\ntitle: 계획\n---\n# 머리말\n\n본문\n";

  test("opens on its preview, front matter as a table, and switches to its source", async () => {
    const { container } = open({ "notes.md": notes }, "notes.md");
    await settle();
    const table = container.querySelector('[data-testid="markdown-front-matter"]');
    expect(table?.textContent).toBe("title계획");
    expect(container.querySelector("h1")?.textContent).toBe("머리말");
    expect(container.textContent).not.toContain("줄 1, 열 1");
    const source = container.querySelector<HTMLButtonElement>('[data-testid="file-mode-source"]');
    source?.click();
    expect(source?.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector('[data-testid="markdown-preview-frame"]')).toBeNull();
    expect(container.textContent).toContain("줄 1, 열 1");
  });

  test("opened at a line, shows its source at that line", async () => {
    const { container } = open({ "notes.md": notes }, "notes.md", {
      location: { path: "notes.md", lineStart: 4 },
    });
    await settle();
    expect(
      container.querySelector('[data-testid="file-mode-source"]')?.getAttribute("aria-pressed"),
    ).toBe("true");
    expect(container.textContent).toContain("줄 4, 열 1");
  });
});

describe("a CSV or TSV file", () => {
  test("opens in an editable table view, commits cell edits and row/column changes, and saves explicitly", async () => {
    const { container, text } = open({ "data.csv": "name,count\nalpha,1\n" }, "data.csv");
    await settle();
    expect(container.querySelector('[data-testid="file-mode-preview"]')?.textContent?.trim()).toBe(
      "표",
    );
    expect(container.querySelector('[data-testid="delimited-table-panel"]')).not.toBeNull();
    expect(container.textContent).toContain("2행 · 2열");

    // Double-click cell (1, 1) ("1"), edit to "42,000", commit on Enter.
    const cell = container.querySelector<HTMLElement>('[data-table-cell="1:1"]');
    expect(cell?.textContent).toBe("1");
    cell?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await settle();
    const input = container.querySelector<HTMLInputElement>('[data-testid="table-cell-input"]');
    expect(input?.value).toBe("1");
    if (input) {
      input.value = "42,000";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    }
    await settle();
    // Manual save: still dirty until Save button is pressed.
    expect(text("data.csv")).toBe("name,count\nalpha,1\n");
    const saveButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="file-save-button"]',
    );
    expect(saveButton?.disabled).toBe(false);

    // Add a row, then save.
    const addRow = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.trim() === "행 추가",
    );
    addRow?.click();
    await settle();
    expect(container.textContent).toContain("3행 · 2열");

    saveButton?.click();
    await settle();
    expect(text("data.csv")).toBe('name,count\nalpha,"42,000"\n,\n');
    expect(saveButton?.disabled).toBe(true);

    // Switching to Source shows the exact serialized CSV.
    container.querySelector<HTMLButtonElement>('[data-testid="file-mode-source"]')?.click();
    await settle();
    expect(editorOf(container)?.state.doc.toString()).toBe('name,count\nalpha,"42,000"\n,\n');
  });

  test("edits TSV cells using tab delimiters and reports malformed quotes with an Open in Source button", async () => {
    const { container, text } = open({ "items.tsv": "key\tval\na\t1\n" }, "items.tsv");
    await settle();
    const cell = container.querySelector<HTMLElement>('[data-table-cell="1:1"]');
    cell?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await settle();
    const input = container.querySelector<HTMLInputElement>('[data-testid="table-cell-input"]');
    if (input) {
      input.value = "2";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new FocusEvent("blur"));
    }
    await settle();
    container.querySelector<HTMLButtonElement>('[data-testid="file-save-button"]')?.click();
    await settle();
    expect(text("items.tsv")).toBe("key\tval\na\t2\n");

    const broken = open({ "bad.csv": 'a,b\n"unclosed,2\n' }, "bad.csv");
    await settle();
    const alert = broken.container.querySelector('[data-testid="table-parse-error"]');
    expect(alert?.textContent).toContain("이 파일을 표로 읽을 수 없습니다");
    expect(alert?.textContent).toContain("2줄 1열");
    alert?.querySelector<HTMLButtonElement>("button")?.click();
    await settle();
    expect(editorOf(broken.container)?.state.doc.toString()).toBe('a,b\n"unclosed,2\n');
  });
});

describe("what the Pane says instead", () => {
  test("a file without a panel says so with its size and offers a download", async () => {
    const { container } = open({ "data.bin": "0123456789" }, "data.bin");
    await settle();
    expect(container.textContent).toContain("이 바이너리 파일은 미리 볼 수 없습니다");
    expect(container.textContent).toContain("10 B");
    expect(container.querySelector("button")?.textContent).toBe("다운로드");
  });

  test("a caller's preview takes a file without a panel, following its versions", async () => {
    const preview = vi.fn((file: () => { path: string; revision?: string }) => (
      <p data-testid="custom">{() => `${file().path}@${file().revision}`}</p>
    ));
    const { container, change } = open({ "report.pdf": "%PDF" }, "report.pdf", {
      renderUnsupportedFile: preview,
    });
    await settle();
    const custom = () => container.querySelector('[data-testid="custom"]')?.textContent;
    expect(custom()).toBe("/work/report.pdf@1");
    change("report.pdf", "%PDF-2");
    await settle();
    expect(custom()).toBe("/work/report.pdf@2");
    expect(preview).toHaveBeenCalledOnce();
  });

  test("a missing file says so, and retrying asks the Host again", async () => {
    const { container, subscribed } = open({}, "gone.ts");
    await settle();
    expect(container.textContent).toContain("해당 경로에 파일이 없습니다");
    container.querySelector("button")?.click();
    await settle();
    expect(subscribed).toEqual(["gone.ts", "gone.ts"]);
  });

  test("a Pane whose Host is not connected says so", async () => {
    const { container } = open({ "a.ts": "x" }, "a.ts", { connected: false });
    await settle();
    expect(container.textContent).toContain("호스트 연결이 끊겨 파일을 열 수 없습니다");
  });

  test("a file above the display limit gives only its size", async () => {
    const { container } = open({ "huge.log": "x".repeat(50 * 1024 * 1024 + 1) }, "huge.log");
    await settle();
    expect(container.textContent).toContain("미리보기 용량 제한을 초과한 파일입니다");
    expect(container.textContent).toContain("50.0 MB");
  });
});
