// @vitest-environment jsdom

import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { type AgentPaneCommand, agentPaneCommands } from "../agent-pane-commands";
import { api } from "../api";
import { projectionFromSnapshot } from "../model";
import { act } from "../test-support/act";
import {
  type ItemCommand,
  type ItemCommandContext,
  itemCommands,
  type WorkspaceItem,
} from "./item-commands";
import {
  agentPane,
  button,
  click,
  connectControl,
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
  P4,
  P7,
  type StubServer,
  setCompact,
  settle,
  stubBrowser,
  stubServer,
  T1,
  T2,
  T3,
  T9,
  terminalPane,
  until,
  visibleTab,
  W1,
  W2,
  W3,
} from "./test-harness";

// Lightweight surface stand-ins: jsdom does not host xterm or the Agent stream.
const received = vi.fn<(paneId: string, action: AgentPaneCommand, selected: boolean) => void>();
function toolListener(paneId: string) {
  agentPaneCommands(paneId, (action) =>
    received(
      paneId,
      action,
      document.querySelector(`[data-pane-id="${paneId}"].focused[aria-hidden="false"]`) !== null,
    ),
  );
}
vi.mock("../components/agent-surface", () => ({
  AgentSurface: ({ paneId }: { paneId: string }) => {
    toolListener(paneId);
    return (
      <div data-testid="message-input-root">
        <textarea />
      </div>
    );
  },
}));
vi.mock("../components/terminal-surface", () => ({
  TerminalSurface: ({ paneId }: { paneId: string }) => {
    toolListener(paneId);
    return <textarea class="xterm-helper-textarea" />;
  },
}));
// A Host's runtime reports arrive sealed; this stand-in opens the plain JSON the tests send.
vi.mock("../e2e/runtime", () => ({
  openSealedRuntime: async (_daemonId: string, sealed: string) => JSON.parse(sealed),
}));

/** Reports `command` running in Pane `P2`, as the Host's sealed Terminal commands do. */
async function terminalRuns(control: Awaited<ReturnType<typeof connectControl>>, command: string) {
  await act(async () =>
    control.receive({
      type: "sealedRuntime",
      daemonId: HOST_ID,
      sealed: JSON.stringify({
        purpose: "runtime.terminalCommands",
        clear: [{ paneId: P2, command }],
      }),
    }),
  );
  await until(() => document.querySelector(".terminal-activity")?.textContent === command);
}

vi.mock("../components/agent-work-surface", () => ({
  AgentWorkSurface: ({ paneId }: { paneId: string }) => {
    toolListener(paneId);
    return <div />;
  },
}));

// Distinct revisions show which aggregate each precondition names.
const tab1 = {
  ...fixtureTab(T1, W1, [agentPane(P1), terminalPane(P2)], "Tab 1"),
  revision: 3,
};
const tab2 = { ...fixtureTab(T2, W1, [terminalPane(P3)], "Tab 2"), revision: 5 };
const filePaneId = fixtureId(35);
const file = {
  id: filePaneId,
  content: {
    type: "work",
    provider: "codex",
    sourcePaneId: P1,
    cwd: "/repo",
    target: { kind: "file", path: "/repo/notes.md" },
  },
} as const;
const tab3 = { ...fixtureTab(T3, W2, [terminalPane(P4)], "Tab 3"), revision: 1 };
const fileTab = fixtureTab(T9, W3, [terminalPane(P7), file], "Files");
const fileWorkspace = fixtureWorkspace(W3, "Workspace C", [fileTab]);
const closePane = {
  command: { type: "tabClosePane", tabId: T1, paneId: P2 },
  preconditions: [{ aggregate: { type: "tab", id: T1 }, expectedRevision: 3 }],
};
const closeTab = {
  command: { type: "tabDelete", tabId: T2 },
  preconditions: [{ aggregate: { type: "tab", id: T2 }, expectedRevision: 5 }],
};

let unmount = async () => {};
let context: ItemCommandContext;
let server: StubServer;
beforeEach(async () => {
  vi.clearAllMocks();
  stubBrowser();
  window.history.replaceState(null, "", "/");
  const snapshot = fixtureSnapshot(
    [
      { ...fixtureWorkspace(W1, "Workspace A", [tab1, tab2]), revision: 2 },
      { ...fixtureWorkspace(W2, "Workspace B", [tab3]), revision: 4 },
      fileWorkspace,
    ],
    [tab1, tab2, tab3, fileTab],
  );
  snapshot.workspaceIndex.revision = 7;
  server = stubServer({ snapshot });
  context = {
    projection: projectionFromSnapshot(snapshot),
    compact: false,
    coarsePointer: false,
    nativeBrowser: false,
    fileManager: null,
    runTool: vi.fn(),
    agents: undefined,
    labels: new Map(),
    details: undefined,
    share: vi.fn(),
    edit: vi.fn(),
    titleFor: (_id, fallback) => fallback,
    busy: () => false,
    closing: () => false,
    close: vi.fn(),
    createTab: vi.fn(),
    reopen: vi.fn(),
    moveTab: vi.fn(),
    moveTabToWorkspace: vi.fn(),
    createPane: vi.fn(),
    setHandled: vi.fn(),
    setRead: vi.fn(),
    setNotifications: vi.fn(),
  };
  ({ unmount } = await mountApp());
  await until(() => document.querySelector(`[data-pane-id="${P2}"]`) !== null);
});
afterEach(async () => {
  await unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The request each click sends, without its delivery identity. */
async function sent(close: () => Promise<void>) {
  vi.mocked(api.mutate).mockClear();
  await close();
  await until(() => vi.mocked(api.mutate).mock.calls.length > 0);
  expect(api.mutate).toHaveBeenCalledTimes(1);
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  const result = vi.mocked(api.mutate).mock.results[0];
  if (result?.type === "return") await result.value;
  await settle();
  const [request] = vi.mocked(api.mutate).mock.calls[0] ?? [];
  return { command: request?.command, preconditions: request?.preconditions };
}
async function focusPane(paneId: string) {
  await act(async () =>
    window.dispatchEvent(new CustomEvent("stoa-focus-pane", { detail: { paneId } })),
  );
  await settle();
}
async function closeShortcut() {
  await act(async () => {
    const target = document.activeElement ?? window;
    target.dispatchEvent(
      new KeyboardEvent("keydown", { code: "KeyK", key: "k", ctrlKey: true, bubbles: true }),
    );
    target.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyW", bubbles: true }));
  });
  await settle();
}

test("idle Pane, Tab and Workspace closes send the same request without asking", async () => {
  expect(await sent(() => click(find(`[data-pane-id="${P2}"] [aria-label="패널 닫기"]`)))).toEqual(
    closePane,
  );
  expect(
    await sent(() => click(find('.workspace-list [aria-label="Tab 1 탭의 2번 터미널 패널 닫기"]'))),
  ).toEqual(closePane);
  await focusPane(P2);
  expect(await sent(closeShortcut)).toEqual(closePane);

  expect(await sent(() => click(find('.tab-list [aria-label="Tab 2 탭 닫기"]')))).toEqual(closeTab);
  expect(await sent(() => click(find('.workspace-list [aria-label="Tab 2 탭 닫기"]')))).toEqual(
    closeTab,
  );

  expect(
    await sent(() => click(find('.workspace-list [aria-label="Workspace B 워크스페이스 닫기"]'))),
  ).toEqual({
    command: { type: "workspaceDelete", workspaceId: W2 },
    preconditions: [
      { aggregate: { type: "workspace", id: W2 }, expectedRevision: 4 },
      { aggregate: { type: "workspaceIndex" }, expectedRevision: 7 },
      { aggregate: { type: "tab", id: T3 }, expectedRevision: 1 },
    ],
  });
});

const command = (id: string) => find(`[role="menu"][data-open] [data-testid="item-command-${id}"]`);
const openDrawer = () => click(button("워크스페이스 전환"));
const openSheet = () => click(button("패널 전환"));

test("an idle close publishes Undo and background closes keep the compact workspace drawer open", async () => {
  await focusPane(P2);
  await setCompact(true);
  expect(
    await sent(async () => {
      await click(button("현재 패널 메뉴"));
      await click(command("close"));
    }),
  ).toEqual(closePane);
  expect(find('[data-slot="app-toast"]').textContent).toBe("터미널 닫음되돌리기");

  expect(
    await sent(async () => {
      await openSheet();
      await click(find('[data-side="bottom"] [aria-label="터미널 메뉴"]'));
      await click(command("close"));
    }),
  ).toEqual(closePane);

  expect(
    await sent(async () => {
      await openDrawer();
      await click(find('[data-side="left"] [aria-label="Tab 2 메뉴"]'));
      await click(command("close"));
    }),
  ).toEqual(closeTab);
  expect(find('[data-slot="app-toast"]').textContent).toBe("Tab 2 닫음되돌리기");
  expect(
    find('[data-slot="app-toast-viewport"][data-placement="top"] [data-slot="app-toast"]'),
  ).toBeTruthy();
  expect(
    document.querySelector('[data-side="left"][data-open] [data-slot="app-toast"]'),
  ).toBeNull();

  expect(
    await sent(async () => {
      await click(find('[data-side="left"][data-open] [aria-label="Workspace B 메뉴"]'));
      await click(command("close"));
    }),
  ).toMatchObject({ command: { type: "workspaceDelete", workspaceId: W2 } });
  const undoToast = find('[data-slot="app-toast"]');
  expect(undoToast.textContent).toBe("Workspace B 닫음되돌리기");
  expect(
    await sent(async () => {
      await click(button("되돌리기"));
    }),
  ).toMatchObject({ command: { type: "closedItemRestore" } });
  expect(find('[data-side="left"][data-open]')).toBeTruthy();
});

test.each([
  { kind: "terminal", compact: false },
  { kind: "terminal", compact: true },
  { kind: "agent", compact: false },
  { kind: "agent", compact: true },
] as const)(
  "a running $kind requires confirmation (compact=$compact)",
  async ({ kind, compact }) => {
    const control = await connectControl();
    if (kind === "terminal") await terminalRuns(control, "bun");
    else
      await act(async () =>
        control.receive({
          type: "agentStatuses",
          statuses: [{ paneId: P1, state: "running" }],
        }),
      );
    const paneId = kind === "terminal" ? P2 : P1;
    await setCompact(compact);
    await focusPane(paneId);
    const ask = async () => {
      if (compact) {
        await click(button("현재 패널 메뉴"));
        await click(command("close"));
      } else if (kind === "terminal") await closeShortcut();
      else await click(find(`[data-pane-id="${paneId}"] [aria-label="패널 닫기"]`));
      const dialog = find('[role="alertdialog"][data-open]');
      expect(dialog.textContent).toContain(
        kind === "terminal" ? "터미널에서 실행 중인 bun" : "에이전트의 진행 중인 작업",
      );
      expect(api.mutate).not.toHaveBeenCalled();
    };
    await ask();
    await click(button("취소"));
    await until(() => !document.querySelector('[role="alertdialog"][data-open]'));
    expect(api.mutate).not.toHaveBeenCalled();
    await ask();
    const action = find('[data-slot="alert-dialog-action"]');
    expect(action.getAttribute("data-variant")).toBe("destructive");
    await click(action);
    await until(() => vi.mocked(api.mutate).mock.calls.length > 0);
    expect(api.mutate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        command: { type: "tabClosePane", paneId, tabId: T1 },
      }),
    );
    expect(document.querySelector('[data-slot="app-toast"]')).toBeNull();
  },
);

test("closing a Workspace asks about all running Panes in it", async () => {
  const control = await connectControl();
  await terminalRuns(control, "bun");
  await act(async () =>
    control.receive({ type: "agentStatuses", statuses: [{ paneId: P1, state: "running" }] }),
  );
  await setCompact(true);
  await openDrawer();
  await click(find('[data-side="left"] [aria-label="Workspace A 메뉴"]'));
  await click(command("close"));
  const dialog = find('[role="alertdialog"][data-open]');
  expect(dialog.textContent).toContain("터미널에서 실행 중인 bun");
  expect(dialog.textContent).toContain("에이전트의 진행 중인 작업");
  expect(api.mutate).not.toHaveBeenCalled();
  await click(button("취소"));
  expect(find('[data-side="left"][data-open]')).toBeTruthy();
});

test("closing the on-screen Tab closes the compact drawer", async () => {
  await setCompact(true);
  await openDrawer();
  vi.mocked(api.mutate).mockImplementationOnce(async () => {
    server.snapshot = fixtureSnapshot(
      [
        fixtureWorkspace(W1, "Workspace A", [tab2]),
        fixtureWorkspace(W2, "Workspace B", [tab3]),
        fileWorkspace,
      ],
      [tab2, tab3, fileTab],
      2,
    );
    return { status: "applied", sequence: 2, revisions: [] };
  });
  await click(find('[data-side="left"] [aria-label="Tab 1 메뉴"]'));
  await click(command("close"));
  await until(() => !document.querySelector('[data-side="left"][data-open]'));
  expect(visibleTab().id).toBe(`tab-panel-${T2}`);
  expect(
    document.querySelector(
      '[data-slot="app-toast-viewport"][data-placement="top"] [data-slot="app-toast"]',
    ),
  ).not.toBeNull();
});

test("Undo uses the newest successful delivery ID with no closed list lookup", async () => {
  await sent(() => click(find(`[data-pane-id="${P2}"] [aria-label="패널 닫기"]`)));
  await sent(() => click(find('.tab-list [aria-label="Tab 2 탭 닫기"]')));
  const id = vi.mocked(api.mutate).mock.calls[0]?.[0].mutationId;
  expect(id).toBeTruthy();
  expect(document.querySelectorAll('[data-slot="app-toast"]')).toHaveLength(1);
  await click(button("되돌리기"));
  expect(vi.mocked(api.mutate).mock.calls[1]?.[0].command).toEqual({
    type: "closedItemRestore",
    closedItemId: id,
  });
  expect(api.closedItems).not.toHaveBeenCalled();
});

const commandGroups = ["identity", "create", "details", "close"] as const;
const itemMenuGroups = {
  workspace: [["rename"], ["new-tab"], ["read", "handled"], ["close"]],
  tab: [
    ["rename"],
    ["new-tab", "reopen", "move-before", "move-after", "move-to-workspace"],
    ["read", "handled", "notifications"],
    ["close"],
  ],
  pane: [
    ["rename", "tool-search", "tool-download", "tool-open", "tool-reveal"],
    ["splitHorizontal", "splitVertical", "new-pane"],
    ["share", "copy-cwd", "copy-session", "read", "handled", "notifications"],
    ["close"],
  ],
} as const;

function catalogGroups(kind: WorkspaceItem["kind"], commands: ItemCommand[]) {
  const available = new Set(commands.map(({ id }) => id));
  const groups = itemMenuGroups[kind].map((ids) => ids.filter((id) => available.has(id)));
  expect(commands.map(({ group, id }) => [group, id])).toEqual(
    groups.flatMap((ids, index) => ids.map((id) => [commandGroups[index], id])),
  );
  return groups.filter((ids) => ids.length > 0);
}

async function menuIds(
  selector: string,
  surface: string,
  gesture: "contextmenu" | "click",
  item: WorkspaceItem,
  compact = false,
  horizontal = false,
) {
  const trigger = find(selector);
  if (gesture === "click") await click(trigger);
  else {
    await act(async () =>
      trigger.dispatchEvent(
        new MouseEvent("contextmenu", {
          button: 2,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    await settle();
  }
  const actual = find(`[data-testid="item-menu-${surface}"][data-open]`);
  const expected = itemCommands(item, { ...context, compact, horizontal }, null);
  const groups: string[][] = [[]];
  const showIcons = expected.every(({ icon }) => Boolean(icon));
  for (const child of actual.children) {
    if (child.matches('[data-slot="dropdown-menu-separator"]')) {
      groups.push([]);
      continue;
    }
    const testId = child.getAttribute("data-testid");
    if (!testId?.startsWith("item-command-")) continue;
    groups.at(-1)?.push(testId.slice("item-command-".length));
    const chevrons = child.getAttribute("aria-haspopup") === "menu" ? 1 : 0;
    expect(child.querySelectorAll("svg")).toHaveLength(chevrons + Number(showIcons));
  }
  expect(groups, surface).toEqual(catalogGroups(item.kind, expected));
  expect(groups.length).toBeLessThanOrEqual(4);
  expect(groups.every((ids) => ids.length > 0)).toBe(true);
  if (item.kind === "pane")
    expect(groups[0]).toEqual([
      "rename",
      item.paneId === filePaneId ? "tool-download" : "tool-search",
    ]);
  await act(async () =>
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
  );
  await settle();
}

test("all rendered item menus use the catalog's nonempty groups in order and keep icons uniform", async () => {
  const workspace = context.projection.workspaces[W1];
  if (!workspace) throw new Error("Missing fixture workspace");
  const workspaceItem = { kind: "workspace", workspace } as const;
  const tabItem = { kind: "tab", tab: tab1 } as const;
  const paneItem = { kind: "pane", tab: tab1, paneId: P1 } as const;
  const rail = ".workspace-list";
  await menuIds(
    `${rail} [data-sortable-id="${W1}"] .workspace-heading .tree-target`,
    "rail-workspace-context",
    "contextmenu",
    workspaceItem,
  );
  await menuIds(
    `${rail} [aria-label="Workspace A 메뉴"]`,
    "rail-workspace",
    "click",
    workspaceItem,
  );
  await menuIds(
    `.tab-list [role="tab"][id="tab-${T1}"]`,
    "tab-strip",
    "contextmenu",
    tabItem,
    false,
    true,
  );
  await menuIds(
    `${rail} [data-tab-id="${T1}"] > .tree-item .tree-target`,
    "rail-tab-context",
    "contextmenu",
    tabItem,
  );
  await menuIds(`${rail} [aria-label="Tab 1 메뉴"]`, "rail-tab", "click", tabItem);
  await menuIds(
    `${rail} [data-pane-row-id="${P1}"] .tree-target`,
    "rail-pane-context",
    "contextmenu",
    paneItem,
  );
  await menuIds(
    `${rail} [data-pane-row-id="${P1}"] [aria-label="Codex 메뉴"]`,
    "rail-pane",
    "click",
    paneItem,
  );
  await menuIds(`[data-pane-id="${P1}"] .pane-drag-handle`, "pane-header", "contextmenu", paneItem);

  await setCompact(true);
  await focusPane(P1);
  await menuIds('[aria-label="현재 패널 메뉴"]', "current-pane", "click", paneItem, true);
  await openSheet();
  await menuIds(
    '[data-side="bottom"] [aria-label="Codex 메뉴"]',
    "sheet-pane",
    "click",
    paneItem,
    true,
  );
  await focusPane(P2);
  await menuIds(
    '[aria-label="현재 패널 메뉴"]',
    "current-pane",
    "click",
    { kind: "pane", tab: tab1, paneId: P2 },
    true,
  );
  await focusPane(filePaneId);
  await menuIds(
    '[aria-label="현재 패널 메뉴"]',
    "current-pane",
    "click",
    { kind: "pane", tab: fileTab, paneId: filePaneId },
    true,
  );
  await openDrawer();
  await menuIds(
    '[data-side="left"] [aria-label="Workspace A 메뉴"]',
    "drawer-workspace",
    "click",
    workspaceItem,
    true,
  );
  await menuIds(
    '[data-side="left"] [aria-label="Tab 1 메뉴"]',
    "drawer-tab",
    "click",
    tabItem,
    true,
  );
  await menuIds(
    `[data-side="left"] [data-pane-row-id="${P1}"] [aria-label="Codex 메뉴"]`,
    "drawer-pane",
    "click",
    paneItem,
    true,
  );
});

test("all applicable Agent actions fit the same four groups", () => {
  const workspace = context.projection.workspaces[W1];
  if (!workspace) throw new Error("Missing fixture workspace");
  const tab = fixtureTab(T1, W1, [agentPane(P1)], "Agent");
  const richContext: ItemCommandContext = {
    ...context,
    details: { cwd: "/repo", sessionId: "session" },
    projection: {
      ...context.projection,
      tabs: { ...context.projection.tabs, [T1]: tab },
      agentStatuses: { [P1]: { paneId: P1, state: "completed", completionKey: "turn" } },
    },
  };
  for (const item of [
    { kind: "workspace", workspace },
    { kind: "tab", tab },
    { kind: "pane", tab, paneId: P1 },
  ] as const) {
    const groups = catalogGroups(item.kind, itemCommands(item, richContext, null));
    expect(groups).toHaveLength(4);
    expect(groups[2]).toContain("read");
    expect(groups[2]).toContain("handled");
    if (item.kind === "pane")
      expect(groups[2]).toEqual([
        "share",
        "copy-cwd",
        "copy-session",
        "read",
        "handled",
        "notifications",
      ]);
  }
});

test("opening a Pane tool from the rail selects its unmounted Tab before delivering the command", async () => {
  expect(document.querySelector(`[data-pane-id="${filePaneId}"]`)).toBeNull();
  await click(
    find(`.workspace-list [data-pane-row-id="${filePaneId}"] .tree-actions [aria-haspopup="menu"]`),
  );
  const download = command("tool-download");
  expect(download.textContent).toContain("서버를 거쳐 암호화 없이 전달됩니다");
  await click(download);
  await until(() => received.mock.calls.length > 0);
  expect(received).toHaveBeenCalledExactlyOnceWith(filePaneId, "download", true);
});

test("a compact sheet tool selects a hidden Pane and closes the sheet", async () => {
  await setCompact(true);
  await openSheet();
  await click(find(`[data-side="bottom"] [data-pane-row-id="${P2}"] [aria-haspopup="menu"]`));
  await click(command("tool-search"));
  await until(() => received.mock.calls.length > 0);
  expect(received).toHaveBeenCalledExactlyOnceWith(P2, "search", true);
  expect(document.querySelector('[data-side="bottom"][data-open]')).toBeNull();
});

test.each(["header", "rail", "menu", "shortcut"] as const)(
  "closing the selected Pane through the %s focuses the next Pane's content after the receipt",
  async (surface) => {
    await focusPane(P1);
    await until(() => document.activeElement === find(`[data-pane-id="${P1}"] textarea`));
    const remaining = { ...fixtureTab(T1, W1, [terminalPane(P2)], "Tab 1"), revision: 4 };
    vi.mocked(api.mutate).mockImplementationOnce(async () => {
      server.snapshot = fixtureSnapshot(
        [
          fixtureWorkspace(W1, "Workspace A", [remaining, tab2]),
          fixtureWorkspace(W2, "Workspace B", [tab3]),
          fileWorkspace,
        ],
        [remaining, tab2, tab3, fileTab],
        2,
      );
      return { status: "applied", sequence: 2, revisions: [] };
    });
    if (surface === "shortcut") await closeShortcut();
    else if (surface === "header")
      await click(find(`[data-pane-id="${P1}"] [aria-label="패널 닫기"]`));
    else if (surface === "rail")
      await click(find(`.workspace-list [data-pane-row-id="${P1}"] .tree-close`));
    else {
      await click(find(`.workspace-list [data-pane-row-id="${P1}"] [aria-haspopup="menu"]`));
      await click(command("close"));
    }
    await until(() => document.querySelector(`[data-pane-id="${P1}"]`) === null);
    await until(() => document.activeElement === find(`[data-pane-id="${P2}"] textarea`));
  },
);

function closingReceipt() {
  let complete!: () => void;
  vi.mocked(api.mutate).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        complete = () => {
          const remaining = fixtureTab(T1, W1, [terminalPane(P2)], "Tab 1");
          server.snapshot = fixtureSnapshot(
            [
              fixtureWorkspace(W1, "Workspace A", [remaining, tab2]),
              fixtureWorkspace(W2, "Workspace B", [tab3]),
              fileWorkspace,
            ],
            [remaining, tab2, tab3, fileTab],
            2,
          );
          resolve({ status: "applied", sequence: 2, revisions: [] });
        };
      }),
  );
  return () => complete();
}

test.each([true, false])(
  "closing a split Pane returns within the Tab on desktop and across Workspaces on compact (%s)",
  async (compact) => {
    await focusPane(P4);
    await focusPane(P1);
    await setCompact(compact);
    const complete = closingReceipt();
    if (compact) {
      await click(button("현재 패널 메뉴"));
      await click(command("close"));
    } else await closeShortcut();
    await until(() => vi.mocked(api.mutate).mock.calls.length === 1);
    complete();
    await until(() => document.querySelector('[data-slot="app-toast"]') !== null);
    expect(visibleTab().id).toBe(`tab-panel-${compact ? T3 : T1}`);
    expect(visibleTab().querySelector(".focused")?.getAttribute("data-pane-id")).toBe(
      compact ? P4 : P2,
    );
  },
);

test("a close that applies after navigation leaves the newer Workspace and Tab selected", async () => {
  await focusPane(P1);
  const complete = closingReceipt();
  await click(find(`[data-pane-id="${P1}"] [aria-label="패널 닫기"]`));
  await until(() => vi.mocked(api.mutate).mock.calls.length === 1);
  await click(find(`.workspace-row[data-sortable-id="${W2}"] .workspace-heading .tree-target`));
  await until(() => visibleTab().id === `tab-panel-${T3}`);
  complete();
  await until(() => document.querySelector('[data-slot="app-toast"]') !== null);
  expect(visibleTab().id).toBe(`tab-panel-${T3}`);
});

test("an older close repairs focus without replacing a newer undo toast", async () => {
  await focusPane(P1);
  const complete = closingReceipt();
  await click(find(`[data-pane-id="${P1}"] [aria-label="패널 닫기"]`));
  await until(() => vi.mocked(api.mutate).mock.calls.length === 1);
  await click(find('.workspace-list [aria-label="Workspace B 워크스페이스 닫기"]'));
  await until(
    () =>
      document
        .querySelector('[data-slot="app-toast"]')
        ?.textContent?.includes("Workspace B 닫음") === true,
  );
  complete();
  await until(() => document.activeElement === find(`[data-pane-id="${P2}"] textarea`));
  expect(find('[data-slot="app-toast"]').textContent).toBe("Workspace B 닫음되돌리기");
});
