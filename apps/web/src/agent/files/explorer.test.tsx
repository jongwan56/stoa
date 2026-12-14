// @vitest-environment jsdom

import {
  explorerShowsHiddenFiles,
  setExplorerSort,
  toggleExplorerHiddenFiles,
} from "@stoa/agent-core/explorer-preferences";
import type { ExplorerDirectory, ExplorerEntry } from "@stoa/agent-core/file-explorer";
import type { Toaster } from "@stoa/agent-core/toast";
import { untrack } from "@stoa/view";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { clientFixture, mountView, paneModel, settle } from "../test-kit";
import { FileExplorerPane } from "./explorer";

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
  setExplorerSort("name");
  if (!untrack(explorerShowsHiddenFiles)) toggleExplorerHiddenFiles();
});

function entry(path: string, kind: ExplorerEntry["kind"] = "file"): ExplorerEntry {
  const name = path.split("/").pop() ?? path;
  return { path, name, kind, size: 0, modifiedAt: "2026-11-20T00:00:00Z" };
}

const WORKSPACE: Record<string, ExplorerEntry[]> = {
  ".": [entry("sample.md"), entry("docs", "directory"), entry(".env"), entry("src", "directory")],
  docs: [entry("docs/guide.md")],
  src: [entry("src/main.ts")],
};

let workspaces = 0;

/** Mounts the explorer over a Host that lists `WORKSPACE` and accepts every change. */
function explorer(
  options: {
    canEdit?: boolean;
    listings?: Record<string, ExplorerEntry[]>;
    /** The Host fails its first listing of the workspace. */
    failFirst?: boolean;
  } = {},
) {
  const tree = options.listings ?? WORKSPACE;
  let failing = options.failFirst ?? false;
  const listDirectory = vi.fn(async (_cwd: string, path: string): Promise<ExplorerDirectory> => {
    if (failing) {
      failing = false;
      throw new Error("EACCES: permission denied");
    }
    return { path, entries: tree[path] ?? [] };
  });
  const client = {
    listDirectory,
    createFileEntry: vi.fn(async (input: { parentPath: string; name: string }) => ({
      success: true,
      path: input.parentPath === "." ? input.name : `${input.parentPath}/${input.name}`,
    })),
    renameFileEntry: vi.fn(async (input: { path: string; name: string }) => ({
      success: true,
      renamedPath: input.name,
    })),
  };
  const model = paneModel({
    client: clientFixture(client as never),
    features: { fsEntryOps: options.canEdit ?? true },
  });
  const toast = { show: vi.fn(), copied: vi.fn(), error: vi.fn() } as unknown as Toaster;
  const opened: string[] = [];
  // A workspace of its own keeps each test's open folders apart.
  workspaces += 1;
  mountView(
    () => (
      <FileExplorerPane
        model={model}
        toast={toast}
        serverId="host"
        workspaceRoot={`/work/${workspaces}`}
        onOpenFile={(path) => opened.push(path)}
      />
    ),
    {},
  );
  return { client, toast, opened };
}

const rows = () => [...document.querySelectorAll<HTMLElement>('[role="treeitem"][aria-label]')];
const names = () => rows().map((row) => row.getAttribute("aria-label"));
const row = (name: string) => rows().find((element) => element.getAttribute("aria-label") === name);
const button = (name: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
const field = () => document.querySelector<HTMLInputElement>('[role="tree"] input');

function click(element: Element | null | undefined) {
  element?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
}

function key(element: Element | null | undefined, name: string, init: KeyboardEventInit = {}) {
  element?.dispatchEvent(
    new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init }),
  );
}

/** Lets the Host's answers and the frames that follow them land. */
async function frames() {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
  await settle();
}

describe("the tree", () => {
  test("says it is loading, then lists the workspace with folders first", async () => {
    explorer();
    expect(document.body.textContent).toContain("파일 불러오는 중...");
    await frames();
    expect(document.querySelector('[role="tree"]')).not.toBeNull();
    expect(names()).toEqual(["docs", "src", ".env", "sample.md"]);
    expect(rows().map((element) => element.getAttribute("aria-selected"))).toEqual([
      "false",
      "false",
      "false",
      "false",
    ]);
  });

  test("a pressed folder opens beneath itself, selected, and closes on the next press", async () => {
    const { client } = explorer();
    await frames();
    click(row("docs"));
    await frames();
    expect(names()).toEqual(["docs", "guide.md", "src", ".env", "sample.md"]);
    expect(row("docs")?.getAttribute("aria-selected")).toBe("true");
    expect(row("guide.md")?.firstElementChild?.getAttribute("style")).toContain(
      "padding-left: 24px",
    );
    expect(client.listDirectory.mock.calls.map(([, path]) => path)).toEqual([".", "docs"]);
    click(row("docs"));
    await frames();
    expect(names()).toEqual(["docs", "src", ".env", "sample.md"]);
  });

  test("a pressed file opens, and Enter opens a folder on keydown", async () => {
    const { opened } = explorer();
    await frames();
    click(row("sample.md"));
    const src = row("src");
    key(src, "Enter");
    expect(src?.getAttribute("aria-expanded")).toBe("true");
    await frames();
    expect(opened).toEqual(["sample.md"]);
    expect(names()).toContain("main.ts");
  });

  test("hidden files leave with the toggle, which announces its pressed state", async () => {
    explorer({ listings: { ".": [entry(".github", "directory"), entry(".env")] } });
    await frames();
    expect(names()).toEqual([".github", ".env"]);
    click(button("숨겨진 파일 숨기기"));
    await frames();
    expect(names()).toEqual([]);
    expect(document.body.textContent).toContain("표시되는 파일이 없습니다.");
    expect(button("숨겨진 파일 숨기기")?.getAttribute("aria-pressed")).toBe("true");
  });

  test("the sort turns to 수정일 and back through 크기", async () => {
    explorer();
    await frames();
    const sort = () =>
      [...document.querySelectorAll("button")].find((element) =>
        ["이름", "수정일", "크기"].includes(element.textContent ?? ""),
      );
    expect(sort()?.textContent).toBe("이름");
    click(sort());
    expect(sort()?.textContent).toBe("수정일");
    click(sort());
    click(sort());
    expect(sort()?.textContent).toBe("이름");
  });

  test("a failed listing says why and lists again on 다시 시도", async () => {
    explorer({ failFirst: true });
    await frames();
    expect(document.body.textContent).toContain("EACCES: permission denied");
    const retry = [...document.querySelectorAll("button")].find(
      (element) => element.textContent === "다시 시도",
    );
    expect(
      [...document.querySelectorAll("button")].some((element) => element.textContent === "뒤로"),
    ).toBe(false);
    click(retry);
    await frames();
    expect(names()).toEqual(["docs", "src", ".env", "sample.md"]);
  });
});

describe("naming entries", () => {
  test("새 파일 puts a focused field first in the workspace, and Enter creates and opens it", async () => {
    const { client, opened } = explorer();
    await frames();
    click(button("새 파일"));
    await settle();
    const input = field();
    expect(input?.placeholder).toBe("파일 이름");
    expect(document.activeElement).toBe(input);
    expect(input?.getAttribute("autocapitalize")).toBe("none");
    expect(input?.getAttribute("autocorrect")).toBe("off");
    expect(input?.getAttribute("spellcheck")).toBe("false");
    if (!input) throw new Error("No name field");
    input.value = "  notes.md ";
    // The Enter that ends an IME composition does not create the file.
    key(input, "Enter", { isComposing: true });
    expect(client.createFileEntry).not.toHaveBeenCalled();
    key(input, "Enter");
    input.dispatchEvent(new FocusEvent("blur"));
    await frames();
    expect(client.createFileEntry).toHaveBeenCalledTimes(1);
    expect(client.createFileEntry).toHaveBeenCalledWith(
      expect.objectContaining({ parentPath: ".", name: "notes.md", kind: "file" }),
    );
    expect(opened).toEqual(["notes.md"]);
    expect(field()).toBeNull();
  });

  test("Escape, or leaving the field empty, drops the new entry", async () => {
    const { client } = explorer();
    await frames();
    click(button("새 폴더"));
    await settle();
    key(field(), "Escape");
    await settle();
    expect(field()).toBeNull();
    click(button("새 폴더"));
    await settle();
    field()?.dispatchEvent(new FocusEvent("blur"));
    await settle();
    expect(field()).toBeNull();
    expect(client.createFileEntry).not.toHaveBeenCalled();
  });

  test("a row's menu renames it in place, starting with its whole name selected", async () => {
    const { client } = explorer();
    await frames();
    row("sample.md")?.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }),
    );
    await frames();
    expect(row("sample.md")?.getAttribute("aria-selected")).toBe("true");
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(items.map((item) => item.textContent)).toEqual([
      "새 파일",
      "새 폴더",
      "경로 복사",
      "상대 경로 복사",
      "다운로드",
      "이름 바꾸기",
      "삭제",
    ]);
    click(items.find((item) => item.textContent === "이름 바꾸기"));
    await frames();
    const input = field();
    expect(input?.value).toBe("sample.md");
    expect([input?.selectionStart, input?.selectionEnd]).toEqual([0, "sample.md".length]);
    if (!input) throw new Error("No name field");
    input.value = "memo.md";
    key(input, "Enter");
    await frames();
    expect(client.renameFileEntry).toHaveBeenCalledWith(
      expect.objectContaining({ path: "sample.md", name: "memo.md" }),
    );
  });

  test("without the Host's entry changes there is nothing to make or rename", async () => {
    explorer({ canEdit: false });
    await frames();
    expect(button("새 파일")).toBeNull();
    document
      .querySelector('[role="tree"]')
      ?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await frames();
    expect(document.querySelector('[role="menuitem"]')).toBeNull();
  });
});
