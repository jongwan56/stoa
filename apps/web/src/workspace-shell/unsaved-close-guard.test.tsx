// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../api";
import {
  agentPane,
  click,
  type FixturePane,
  find,
  fixtureSnapshot,
  fixtureTab,
  fixtureWorkspace,
  mountApp,
  P1,
  P2,
  P3,
  P4,
  stubBrowser,
  stubServer,
  T1,
  T2,
  T3,
  terminalPane,
  until,
  W1,
  W2,
} from "./test-harness";

const unsavedWorkPane = vi.hoisted(() => vi.fn());
vi.mock("@/agent", () => ({ unsavedWorkPane }));
const save = vi.fn<() => Promise<boolean>>();
// Lightweight surface stand-ins: jsdom does not host xterm or the Agent stream.
vi.mock("../components/agent-surface", () => ({
  AgentSurface: () => document.createElement("div"),
}));
vi.mock("../components/agent-work-surface", () => ({
  AgentWorkSurface: () => document.createElement("div"),
}));
vi.mock("../components/terminal-surface", () => ({ TerminalSurface: () => null }));

const filePane: FixturePane = {
  id: P2,
  content: {
    type: "work",
    provider: "codex",
    sourcePaneId: P1,
    cwd: "/repo",
    target: { kind: "file", path: "/repo/README.md" },
  },
};

let unmount = async () => {};
beforeEach(async () => {
  vi.clearAllMocks();
  save.mockResolvedValue(true);
  unsavedWorkPane.mockImplementation((paneId) =>
    paneId === P2 ? { path: "/repo/README.md", save } : undefined,
  );
  stubBrowser();
  window.history.replaceState(null, "", "/");
  const tabs = [
    fixtureTab(T1, W1, [agentPane(P1), filePane], "Tab 1"),
    fixtureTab(T2, W1, [terminalPane(P3)], "Tab 2"),
    fixtureTab(T3, W2, [terminalPane(P4)], "Tab 3"),
  ];
  stubServer({
    snapshot: fixtureSnapshot(
      [
        fixtureWorkspace(W1, "Workspace A", tabs.slice(0, 2)),
        fixtureWorkspace(W2, "Workspace B", tabs.slice(2)),
      ],
      tabs,
    ),
  });
  ({ unmount } = await mountApp());
  await until(() => document.querySelector(`[data-pane-id="${P2}"]`) !== null);
});
afterEach(async () => {
  await unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const confirmation = () => document.querySelector('[role="alertdialog"][data-open]');
const dialogButton = (label: string) => {
  const button = [...(confirmation()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
    (item) => item.textContent?.trim() === label,
  );
  if (!button) throw new Error(`Missing dialog button: ${label}`);
  return button;
};
const closeFilePane = () => click(find(`[data-pane-id="${P2}"] [aria-label="패널 닫기"]`));
function sentCommands() {
  return vi.mocked(api.mutate).mock.calls.map(([request]) => request.command);
}

test("closing a file Pane with unsaved edits asks whether to save, discard or cancel", async () => {
  await closeFilePane();
  await until(() => confirmation() !== null);
  expect(confirmation()?.textContent).toContain("/repo/README.md");
  expect(save).not.toHaveBeenCalled();
  expect(api.mutate).not.toHaveBeenCalled();

  await click(dialogButton("취소"));
  await until(() => confirmation() === null);
  expect(save).not.toHaveBeenCalled();
  expect(api.mutate).not.toHaveBeenCalled();
  expect(find(`[data-pane-id="${P2}"]`)).toBeTruthy();

  let finish!: (saved: boolean) => void;
  save.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await closeFilePane();
  await until(() => confirmation() !== null);
  await click(dialogButton("저장 후 닫기"));
  await until(() => confirmation() === null);
  const button = find<HTMLButtonElement>(`[data-pane-id="${P2}"] [aria-label="패널 닫기"]`);
  expect(button.disabled).toBe(true);
  expect(button.getAttribute("aria-busy")).toBe("true");
  expect(button.querySelector(".animate-spin")).not.toBeNull();
  expect(api.mutate).not.toHaveBeenCalled();

  finish(true);
  await until(() => sentCommands().length === 1);
  expect(sentCommands()).toEqual([{ type: "tabClosePane", tabId: T1, paneId: P2 }]);
});

test("choosing don't save closes the file Pane without saving", async () => {
  await closeFilePane();
  await until(() => confirmation() !== null);
  await click(dialogButton("저장 안 하고 닫기"));
  await until(() => sentCommands().length === 1);
  expect(save).not.toHaveBeenCalled();
  expect(sentCommands()).toEqual([{ type: "tabClosePane", tabId: T1, paneId: P2 }]);
});

test("a failed save leaves the editor open and offers discard and close", async () => {
  save.mockRejectedValueOnce(new Error("Host offline"));
  await closeFilePane();
  await until(() => confirmation() !== null);
  await click(dialogButton("저장 후 닫기"));
  await until(() => document.querySelector('[data-slot="close-save-error"]') !== null);
  expect(api.mutate).not.toHaveBeenCalled();
  expect(find('[data-slot="close-save-error"]').textContent).toContain("/repo/README.md");
  expect(find(`[data-pane-id="${P2}"]`)).toBeTruthy();

  vi.mocked(api.mutate).mockResolvedValueOnce({
    status: "rejected",
    code: "test",
    message: "Close rejected",
  });
  await click(find('[data-slot="close-save-error"] button:not([aria-label])'));
  await until(() => sentCommands().length === 1);
  expect(save).toHaveBeenCalledOnce();
  expect(confirmation()).toBeNull();
  expect(find(`[data-pane-id="${P2}"]`)).toBeTruthy();
  expect(find('[data-slot="mutation-error"]').textContent).toContain("Close rejected");
});

test("closing a Tab or Workspace asks before closing unsaved file Panes inside", async () => {
  await click(find('.tab-list [aria-label="Tab 1 탭 닫기 · 패널 2개 포함"]'));
  await until(() => confirmation() !== null);
  await click(dialogButton("저장 후 닫기"));
  await until(() => sentCommands().length === 1);
  expect(save).toHaveBeenCalledTimes(1);

  await click(
    find(
      `.workspace-row[data-sortable-id="${W1}"] .workspace-heading [aria-label="Workspace A 워크스페이스 닫기"]`,
    ),
  );
  await until(() => confirmation() !== null);
  await click(dialogButton("저장 안 하고 닫기"));
  await until(() => sentCommands().length === 2);
  expect(save).toHaveBeenCalledTimes(1);
});

test("closes without asking when no file Pane has unsaved edits", async () => {
  unsavedWorkPane.mockReturnValue(undefined);
  await closeFilePane();
  expect(unsavedWorkPane).toHaveBeenCalledWith(P2);
  expect(confirmation()).toBeNull();
  await until(() => sentCommands().length === 1);

  // Tabs and Workspaces without file Panes never consult the editor.
  await click(find('.tab-list [aria-label="Tab 2 탭 닫기"]'));
  await click(
    find(
      `.workspace-row[data-sortable-id="${W2}"] .workspace-heading [aria-label="Workspace B 워크스페이스 닫기"]`,
    ),
  );
  await until(() => sentCommands().length === 3);
  expect(unsavedWorkPane).toHaveBeenCalledTimes(1);
  expect(confirmation()).toBeNull();
  expect(sentCommands()).toEqual([
    { type: "tabClosePane", tabId: T1, paneId: P2 },
    { type: "tabDelete", tabId: T2 },
    { type: "workspaceDelete", workspaceId: W2 },
  ]);
});
