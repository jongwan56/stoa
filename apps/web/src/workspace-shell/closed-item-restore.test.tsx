// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, type ClosedItemSummary, type MutationReceipt } from "../api";
import type { BootstrapSnapshot } from "../generated/v3-bootstrap.schema";
import type { Tab } from "../generated/v3-server-message.schema";
import { rememberClosedHost } from "../host-operations";
import { act } from "../test-support/act";
import {
  agentPane,
  button,
  click,
  find,
  fixtureId,
  fixtureSnapshot,
  fixtureTab,
  fixtureWorkspace,
  HOST_ID,
  mountApp,
  P1,
  P2,
  P3,
  P7,
  P8,
  P9,
  P11,
  P12,
  P13,
  P14,
  type StubServer,
  settle,
  stubBrowser,
  stubServer,
  T1,
  T2,
  T3,
  T9,
  T10,
  T11,
  T12,
  T13,
  T14,
  terminalPane,
  until,
  visibleTab,
  W1,
  W2,
  W3,
  W4,
} from "./test-harness";

// Each surface offers the input a focus request looks for.
vi.mock("../components/agent-surface", () => ({
  // A view: the Pane mounts it in place.
  AgentSurface: ({ paneId }: { paneId: string }) => {
    const root = document.createElement("div");
    root.dataset.testid = "message-input-root";
    const field = document.createElement("textarea");
    field.setAttribute("aria-label", `${paneId} composer`);
    root.append(field);
    return root;
  },
}));
vi.mock("../components/terminal-surface", () => ({
  // A view: the Pane mounts it in a view island.
  TerminalSurface: ({ paneId }: { paneId: string }) => {
    const textarea = document.createElement("textarea");
    textarea.className = "xterm-helper-textarea";
    textarea.setAttribute("aria-label", `${paneId} terminal`);
    return textarea;
  },
}));

const tab1 = fixtureTab(T1, W1, [agentPane(P1)], "Tab 1");
const tab2 = fixtureTab(T2, W1, [terminalPane(P2)], "Tab 2");
const tab3 = fixtureTab(T3, W2, [terminalPane(P3)], "Tab 3");
function snapshot(
  workspaceB: Tab[],
  workspaceA: Tab[] = [tab1, tab2],
  sequence = 1,
): BootstrapSnapshot {
  return fixtureSnapshot(
    [
      fixtureWorkspace(W1, "Workspace A", workspaceA),
      fixtureWorkspace(W2, "Workspace B", workspaceB),
    ],
    [...workspaceA, ...workspaceB],
    sequence,
  );
}
let nextClosedId = 900;
function closedItem(
  kind: ClosedItemSummary["kind"],
  name: string,
  id = fixtureId(nextClosedId++),
): ClosedItemSummary {
  const item: ClosedItemSummary = {
    daemonId: HOST_ID,
    id,
    kind,
    name,
    workspaceName: "Workspace",
    hostName: "Host",
    tabCount: 1,
    paneCount: 1,
    parts: [],
    paths: [],
    closedAt: "2026-10-27T00:00:00Z",
  };
  rememberClosedHost(item.id, item.daemonId);
  return item;
}

let server: StubServer;
let unmount = async () => {};
beforeEach(async () => {
  vi.clearAllMocks();
  stubBrowser();
  window.history.replaceState(null, "", "/");
  server = stubServer({ snapshot: snapshot([tab3]) });
  ({ unmount } = await mountApp());
  await until(() => document.querySelector(`[data-pane-id="${P1}"]`) !== null);
});
afterEach(async () => {
  delete document.documentElement.dataset.client;
  delete document.documentElement.dataset.nativePlatform;
  await unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function pressReopenDesktop() {
  document.documentElement.dataset.client = "desktop";
  document.documentElement.dataset.nativePlatform = "macos";
  await act(async () => {
    const target = document.activeElement ?? window;
    target.dispatchEvent(
      new KeyboardEvent("keydown", {
        code: "KeyT",
        key: "T",
        metaKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    window.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyT", key: "T" }));
  });
  await settle();
}

async function pressReopenWeb() {
  delete document.documentElement.dataset.client;
  delete document.documentElement.dataset.nativePlatform;
  await act(async () => {
    const target = document.activeElement ?? window;
    target.dispatchEvent(
      new KeyboardEvent("keydown", {
        code: "KeyK",
        key: "k",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    target.dispatchEvent(
      new KeyboardEvent("keydown", {
        code: "KeyT",
        key: "T",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    window.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyT", key: "T" }));
  });
  await settle();
}

async function restore(item: ClosedItemSummary, restored: BootstrapSnapshot) {
  server.closedItems = [item];
  await click(button("최근 닫은 항목"));
  await until(() => document.querySelector(`[aria-label="${item.name} 복구"]`) !== null);
  server.snapshot = restored;
  await click(button(`${item.name} 복구`));
}
const paneInput = (paneId: string) => find(`[data-pane-id="${paneId}"] textarea`);

test("restoring a closed Tab opens it in its Workspace and focuses its first restored Pane", async () => {
  const restoredTab = fixtureTab(T9, W2, [terminalPane(P8), agentPane(P9)], "Restored");
  const item = closedItem("tab", "Restored");
  await restore(item, snapshot([tab3, restoredTab], undefined, 2));

  expect(api.mutate).toHaveBeenCalledWith(
    expect.objectContaining({
      command: { type: "closedItemRestore", closedItemId: item.id },
      preconditions: [],
    }),
  );
  await until(() => visibleTab().id === `tab-panel-${T9}`);
  expect(find(`[data-pane-id="${P8}"]`).classList.contains("focused")).toBe(true);
  expect(find(`[data-pane-id="${P9}"]`).classList.contains("focused")).toBe(false);
  await until(() => document.activeElement === paneInput(P8));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

test("restoring a closed Pane into the open Tab moves focus to that Pane", async () => {
  const restoredTab1 = fixtureTab(T1, W1, [agentPane(P1), terminalPane(P7)], "Tab 1");
  await restore(closedItem("pane", "Terminal"), snapshot([tab3], [restoredTab1, tab2], 2));

  await until(
    () => document.querySelector(`[data-pane-id="${P7}"]`)?.classList.contains("focused") ?? false,
  );
  expect(visibleTab().id).toBe(`tab-panel-${T1}`);
  expect(find(`[data-pane-id="${P1}"]`).classList.contains("focused")).toBe(false);
  await until(() => document.activeElement === paneInput(P7));
});

test("Cmd+Shift+T reopens the most recently closed item, focuses it, and pops the next on repeat", async () => {
  const firstTab = fixtureTab(T9, W2, [terminalPane(P8)], "First");
  const secondTab = fixtureTab(T10, W1, [terminalPane(P9)], "Second");
  const firstItem = closedItem("tab", "First");
  const secondItem = closedItem("tab", "Second");
  vi.mocked(api.closedItems)
    .mockResolvedValueOnce([firstItem, secondItem])
    .mockResolvedValueOnce([secondItem]);

  server.snapshot = snapshot([tab3, firstTab], undefined, 2);
  await pressReopenDesktop();
  expect(api.mutate).toHaveBeenLastCalledWith(
    expect.objectContaining({
      command: { type: "closedItemRestore", closedItemId: firstItem.id },
    }),
  );
  await until(() => visibleTab().id === `tab-panel-${T9}`);
  await until(() => document.activeElement === paneInput(P8));

  server.snapshot = snapshot([tab3, firstTab], [tab1, tab2, secondTab], 3);
  await pressReopenDesktop();
  expect(api.mutate).toHaveBeenLastCalledWith(
    expect.objectContaining({
      command: { type: "closedItemRestore", closedItemId: secondItem.id },
    }),
  );
  await until(() => visibleTab().id === `tab-panel-${T10}`);
  await until(() => document.activeElement === paneInput(P9));
});

test("Cmd+Shift+T right after Cmd+W waits for the close mutation before reading closed items", async () => {
  let resolveClose: (receipt: MutationReceipt) => void = () => {};
  const restoredTab = fixtureTab(T11, W1, [agentPane(P11)], "Just Closed");
  const item = closedItem("pane", "JustClosed");
  vi.mocked(api.mutate).mockImplementationOnce(
    () =>
      new Promise<MutationReceipt>((resolve) => {
        resolveClose = resolve;
      }),
  );
  vi.mocked(api.closedItems).mockImplementationOnce(async () => {
    server.snapshot = snapshot([tab3], [restoredTab, tab2], 3);
    return [item];
  });

  document.documentElement.dataset.client = "desktop";
  document.documentElement.dataset.nativePlatform = "macos";
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        code: "KeyW",
        key: "w",
        metaKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    window.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyW", key: "w" }));
  });
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        code: "KeyT",
        key: "T",
        metaKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    window.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyT", key: "T" }));
  });
  await settle();
  // Still waiting for the in-flight close before asking the Server for closed items.
  expect(api.closedItems).not.toHaveBeenCalled();

  server.snapshot = snapshot([tab3], [tab2], 2);
  resolveClose({ status: "applied", sequence: 1, revisions: [] });
  await until(() => visibleTab().id === `tab-panel-${T11}`);
  expect(api.closedItems).toHaveBeenCalledTimes(1);
  expect(api.mutate).toHaveBeenLastCalledWith(
    expect.objectContaining({
      command: { type: "closedItemRestore", closedItemId: item.id },
    }),
  );
});

test("reopen shortcut stays quiet when empty, ignores overlap, and reports restore failures", async () => {
  vi.mocked(api.closedItems).mockResolvedValueOnce([]);
  await pressReopenWeb();
  expect(api.mutate).not.toHaveBeenCalled();
  expect(document.querySelector('[data-slot="mutation-error"]')).toBeNull();

  // While a list fetch is in flight, a second press does not start a concurrent reopen.
  let resolveList: (items: ClosedItemSummary[]) => void = () => {};
  vi.mocked(api.closedItems).mockImplementationOnce(
    () =>
      new Promise<ClosedItemSummary[]>((resolve) => {
        resolveList = resolve;
      }),
  );
  await pressReopenDesktop();
  await pressReopenDesktop();
  expect(api.closedItems).toHaveBeenCalledTimes(2);
  resolveList([]);
  await settle();

  // A failure surfaces through the shell's floating error notice and unlocks future attempts.
  vi.mocked(api.closedItems).mockRejectedValueOnce(new Error("목록 조회 실패"));
  await pressReopenDesktop();
  await until(
    () =>
      document
        .querySelector('[data-slot="mutation-error"]')
        ?.textContent?.includes("목록 조회 실패") ?? false,
  );
  vi.mocked(api.closedItems).mockResolvedValueOnce([]);
  await pressReopenDesktop();
  expect(api.closedItems).toHaveBeenCalledTimes(4);
});

test("Cmd+Shift+T restores a closed Workspace even from Settings or an empty Workspace list", async () => {
  // Open Settings first.
  document.documentElement.dataset.client = "desktop";
  document.documentElement.dataset.nativePlatform = "macos";
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        code: "Comma",
        key: ",",
        metaKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await settle();
  expect(window.location.pathname).toBe("/settings");

  const restoredTab = fixtureTab(T12, W3, [terminalPane(P12)], "Back From Settings");
  const restoredWs = fixtureWorkspace(W3, "Restored Workspace", [restoredTab]);
  vi.mocked(api.closedItems).mockResolvedValueOnce([closedItem("workspace", "Restored Workspace")]);
  server.snapshot = fixtureSnapshot(
    [
      fixtureWorkspace(W1, "Workspace A", [tab1, tab2]),
      fixtureWorkspace(W2, "Workspace B", [tab3]),
      restoredWs,
    ],
    [tab1, tab2, tab3, restoredTab],
    2,
  );
  await pressReopenDesktop();
  await until(() => window.location.pathname !== "/settings");
  await until(() => visibleTab().id === `tab-panel-${T12}`);
});

test("Cmd+Shift+T restores a closed Workspace when all Workspaces have been closed", async () => {
  await unmount();
  server.snapshot = fixtureSnapshot([], [], 1);
  ({ unmount } = await mountApp());
  await until(() => document.body.textContent?.includes("워크스페이스 만들기") ?? false);

  const restoredTab = fixtureTab(T13, W4, [terminalPane(P13)], "Recovered");
  const restoredWs = fixtureWorkspace(W4, "Recovered Workspace", [restoredTab]);
  vi.mocked(api.closedItems).mockResolvedValueOnce([
    closedItem("workspace", "Recovered Workspace"),
  ]);
  server.snapshot = fixtureSnapshot([restoredWs], [restoredTab], 2);

  await pressReopenDesktop();
  await until(() => document.getElementById(`tab-panel-${T13}`) !== null);
  await until(() => document.activeElement === paneInput(P13));
});

test("Tab context menu offers 닫은 항목 다시 열기 and ClosedItemsPopover blocks the shortcut", async () => {
  vi.mocked(api.closedItems).mockResolvedValueOnce([closedItem("tab", "Pop")]);
  await click(button("최근 닫은 항목"));
  await until(() => document.querySelector('[aria-label="Pop 복구"]') !== null);
  vi.mocked(api.closedItems).mockClear();
  await pressReopenDesktop();
  expect(api.closedItems).not.toHaveBeenCalled();

  await act(async () => {
    (document.activeElement ?? document).dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });
  await until(() => document.querySelector('[role="dialog"]') === null);

  const restoredTab = fixtureTab(T14, W1, [terminalPane(P14)], "From Menu");
  vi.mocked(api.closedItems).mockResolvedValueOnce([closedItem("tab", "From Menu")]);
  server.snapshot = snapshot([tab3], [tab1, tab2, restoredTab], 2);
  await act(async () => {
    find(`#tab-${T1}`).dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }),
    );
  });
  await until(() => document.body.textContent?.includes("닫은 항목 다시 열기") ?? false);
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((node) =>
    node.textContent?.includes("닫은 항목 다시 열기"),
  );
  expect(item).toBeTruthy();
  await click(item as HTMLElement);
  await until(() => visibleTab().id === `tab-panel-${T14}`);
});
