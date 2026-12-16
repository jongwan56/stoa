import { PROTOCOL_MAJOR } from "./generated/protocol";
// @vitest-environment jsdom
// The desktop Workspace sidebar: its tree, states, close actions, width and Workspace creation.

import { expect, test, vi } from "vitest";
import { attentionKind } from "./agent-status";
import { api } from "./api";
import { receiveConversationEvent } from "./conversation";
import type { AgentPaneStatus } from "./generated/v3-server-message.schema";
import { act } from "./test-support/act";
import {
  clickAnywhere,
  container,
  controlSocket,
  installAppHarness,
  remountApp,
  replacePrimaryPaneLayout,
  required,
  resizeCompact,
  setCoarsePointer,
  settle,
  until,
  view,
} from "./test-support/app-harness";

// vi.mock calls are hoisted above the imports, so they take the shared factories from vi.hoisted.
const fixture = await vi.hoisted(() => import("./test-support/app-fixture"));
vi.mock("./browser-storage", fixture.mockBrowserStorage);
vi.mock("./versions", fixture.mockVersions);
vi.mock("./generated/protocol-validators", fixture.mockProtocolValidators);
vi.mock("./api", fixture.mockApi);
vi.mock("./agent-direct", fixture.mockAgentDirect);
vi.mock("./e2e/runtime", fixture.mockSealedRuntime);

installAppHarness();

test("Pane rows name what waits on the user, and a question marks its inactive Tab", async () => {
  await replacePrimaryPaneLayout(["p1", "p4"]);
  const splitRow = '[data-pane-row-id="p4"] > .tree-item > button';
  const singleRow = '[data-pane-row-id="p2"] > .tree-item > button';
  const attention = (selector: string) =>
    required(container.querySelector(selector)).getAttribute("data-attention");
  const tagged = (selector: string) =>
    required(container.querySelector(selector)).hasAttribute("data-waiting-on-user");
  const capsule = (tabId: string) => `.tab-item[data-sortable-id="${tabId}"] > div`;
  const capsuleMark = (tabId: string) =>
    required(container.querySelector(`${capsule(tabId)} [data-provider-icon="codex"]`));
  const control = controlSocket();
  const states: NonNullable<Parameters<typeof attentionKind>[0]>[] = [
    { state: "running", pendingQuestion: true },
    { state: "running", pendingQuestion: false },
    { state: "failed" },
    { state: "interrupted" },
    { state: "completed", read: true },
    { state: "completed", read: true, handled: true },
    {
      state: "completed",
      backgroundTasks: [{ id: "job", kind: "local_bash", description: "Check" }],
    },
    { state: "recovering", pendingQuestion: true },
    { state: "idle" },
    { state: "running", pendingQuestion: true },
  ];
  for (const fields of states) {
    const statuses: AgentPaneStatus[] = [
      { ...fields, paneId: "p4" },
      { ...fields, paneId: "p2" },
    ];
    await act(async () => control.receive({ type: "agentStatuses", statuses }));
    expect(attention(splitRow), String(fields.state)).toBe(attentionKind(statuses[0]));
    expect(attention(singleRow), String(fields.state)).toBe(attentionKind(statuses[1]));
    expect(tagged(capsule("t2")), String(fields.state)).toBe(
      attentionKind(statuses[1]) === "question",
    );
    expect(capsuleMark("t2").getAttribute("fill"), "no fill turns the mark monochrome").not.toBe(
      "currentColor",
    );
    expect(tagged(capsule("t1")), "the active split Tab stays raised").toBe(false);
  }

  await act(async () => required(container.querySelector<HTMLButtonElement>(singleRow)).click());
  expect(attention(singleRow), "the open row still names its question").toBe("question");
  expect(tagged(capsule("t2")), "the active single-Pane Tab stays raised").toBe(false);
  expect(tagged(capsule("t1")), "a question in any child marks an inactive split Tab").toBe(true);

  // With Tab 2 inactive again, a former Agent's status must not mark it.
  await act(async () => required(container.querySelector<HTMLButtonElement>(splitRow)).click());
  expect(tagged(capsule("t2")), "the inactive single-Pane Tab still shows its question").toBe(true);

  // A Pane can change kind before its old Agent status leaves the projection.
  await act(async () =>
    control.receive({
      type: "changeBatch",
      batch: {
        sequence: 3,
        changes: [
          {
            operation: "replace",
            aggregate: { type: "tab", id: "t2" },
            revision: 1,
            value: {
              type: "tab",
              value: {
                id: "t2",
                workspaceId: "w1",
                name: "Tab 2",
                revision: 1,
                layout: { type: "leaf", paneId: "p2" },
                panes: { p2: { id: "p2", content: { type: "terminal" } } },
              },
            },
          },
        ],
      },
    }),
  );
  expect(attention(singleRow), "a Terminal's row stays neutral").toBeNull();
  expect(tagged(capsule("t2")), "a former Agent's status cannot mark its Tab").toBe(false);
});

test("the Daemon switcher owns Host connection status for the rail", async () => {
  const rail = required(container.querySelector<HTMLElement>(".workspace-sidebar"));
  const workspace = required(rail.querySelector<HTMLElement>('[data-sortable-id="w1"]'));
  const heading = required(workspace.querySelector<HTMLElement>(".workspace-heading"));
  expect(heading.querySelector(".tree-target")?.getAttribute("aria-current")).toBe("page");
  expect(heading.querySelector('[aria-label="Workspace A 워크스페이스 닫기"]')).not.toBeNull();
  const control = controlSocket();
  await act(async () => {
    control.open();
    control.receive({
      type: "welcome",
      protocolMajor: PROTOCOL_MAJOR,
      sequence: 1,
      oldestReplaySequence: 0,
      capabilities: [],
    });
  });
  for (const [status, ink] of [
    ["online", "bg-success"],
    ["reconnecting", "bg-warning"],
    ["offline", "bg-muted-foreground"],
  ] as const) {
    await act(async () => control.receive({ type: "daemonStatus", daemonId: "d1", status }));
    expect(rail.querySelector(".status-dot")?.classList).toContain(ink);
    expect(workspace.querySelector(".status-dot, .host-status-icon")).toBeNull();
  }
});

test("desktop sidebar resizes with the keyboard within its width limits", async () => {
  const shell = required(container.querySelector<HTMLElement>(".app-shell"));
  const resizeHandle = required(
    container.querySelector<HTMLHRElement>('hr[aria-label="사이드바 너비 조절"]'),
  );
  expect(shell.style.getPropertyValue("--sidebar-width")).toBe("260px");
  expect(resizeHandle.getAttribute("aria-valuenow")).toBe("260");
  // The handle fills the rail's 8px gutter before the first Pane sheet, past the left safe area.
  expect(resizeHandle.className).toContain(
    "left-[calc(env(safe-area-inset-left)+var(--sidebar-width)-var(--spacing-2))]",
  );
  expect(resizeHandle.className).toContain("w-2");

  await act(async () =>
    resizeHandle.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })),
  );
  expect(shell.style.getPropertyValue("--sidebar-width")).toBe("420px");
  expect(resizeHandle.getAttribute("aria-valuenow")).toBe("420");
  expect(window.localStorage.getItem("stoa.sidebar.width")).toBe("420");

  await act(async () => {
    resizeHandle.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
  });
  expect(shell.style.getPropertyValue("--sidebar-width")).toBe("240px");
  expect(resizeHandle.getAttribute("aria-valuenow")).toBe("240");
  expect(window.localStorage.getItem("stoa.sidebar.width")).toBe("240");

  await act(async () => {
    resizeHandle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
  });
  expect(shell.style.getPropertyValue("--sidebar-width")).toBe("240px");
});

test("a hidden desktop rail gives its column to the Panes and returns to it", async () => {
  const shell = () => required(container.querySelector<HTMLElement>(".app-shell"));
  const rail = () => required(container.querySelector<HTMLElement>("aside.workspace-sidebar"));
  await clickAnywhere('aside.workspace-sidebar [aria-label="사이드바 숨기기"]');
  expect(shell().dataset.sidebarCollapsed).toBe("true");
  expect(shell().style.getPropertyValue("--sidebar-width")).toBe("0px");
  // The rail keeps its width while the column collapses, so the work area slides over it.
  expect(shell().style.getPropertyValue("--sidebar-docked-width")).toBe("260px");
  expect(window.localStorage.getItem("stoa.sidebar.collapsed")).toBe("true");
  expect(rail().getAttribute("aria-hidden")).toBe("true");
  expect(rail().hasAttribute("inert")).toBe(true);
  expect(
    container.querySelector('hr[aria-label="사이드바 너비 조절"]')?.getAttribute("tabindex"),
  ).toBe("-1");

  // The choice belongs to this screen and survives a reload.
  await remountApp();
  expect(shell().dataset.sidebarCollapsed).toBe("true");
  await clickAnywhere('.workspace-header [aria-label="사이드바 열기"]');
  // It comes back in its column, pushing the work area, never over it as a drawer.
  expect(document.querySelector('[data-slot="drawer-content"][data-open]')).toBeNull();
  expect(shell().dataset.sidebarCollapsed).toBe("false");
  expect(shell().style.getPropertyValue("--sidebar-width")).toBe("260px");
  expect(window.localStorage.getItem("stoa.sidebar.collapsed")).toBe("false");
  expect(rail().getAttribute("aria-hidden")).toBe("false");
  expect(container.querySelector('[aria-label="사이드바 열기"]')).toBeNull();
});

test("desktop sidebar pointer drag keeps tracking outside the resize handle", async () => {
  const shell = required(container.querySelector<HTMLElement>(".app-shell"));
  const resizeHandle = required(
    container.querySelector<HTMLHRElement>('hr[aria-label="사이드바 너비 조절"]'),
  );

  await act(async () => {
    resizeHandle.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, clientX: 260, buttons: 1 }),
    );
  });
  expect(shell.dataset.sidebarResizing).toBe("true");

  await act(async () => {
    window.dispatchEvent(
      new PointerEvent("pointermove", { bubbles: true, clientX: 170, buttons: 1 }),
    );
  });
  expect(shell.style.getPropertyValue("--sidebar-width")).toBe("240px");

  await act(async () => {
    window.dispatchEvent(
      new PointerEvent("pointermove", { bubbles: true, clientX: 230, buttons: 1 }),
    );
  });
  expect(shell.style.getPropertyValue("--sidebar-width")).toBe("240px");

  await act(async () => {
    window.dispatchEvent(
      new PointerEvent("pointermove", { bubbles: true, clientX: 250, buttons: 1 }),
    );
  });
  expect(shell.style.getPropertyValue("--sidebar-width")).toBe("250px");

  await act(async () => {
    window.dispatchEvent(
      new PointerEvent("pointermove", { bubbles: true, clientX: 304, buttons: 1 }),
    );
  });
  expect(shell.style.getPropertyValue("--sidebar-width")).toBe("304px");

  await act(async () => {
    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: 304 }));
  });
  expect(shell.dataset.sidebarResizing).toBe("false");
  expect(window.localStorage.getItem("stoa.sidebar.width")).toBe("304");
});

test("the companion's showPane moves this screen even with the conversation closed", async () => {
  const selectedTab = () =>
    container.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.dataset.paneTabId;
  expect(selectedTab()).toBe("t1");
  // The Server sends it only to the person's current device, so the screen follows as it is.
  await act(async () => receiveConversationEvent("d1", { type: "showPane", paneId: "p3" }));
  await until(() => selectedTab() === "t3");
  // A Pane on another Host is not this screen's to show.
  await act(async () => receiveConversationEvent("d2", { type: "showPane", paneId: "p2" }));
  await settle();
  expect(selectedTab()).toBe("t3");
});

test("the docked conversation panel folds like the rail, resizes from its left edge and keeps its width", async () => {
  const shell = () => required(container.querySelector<HTMLElement>(".app-shell"));
  const handle = () =>
    required(container.querySelector<HTMLHRElement>('hr[aria-label="비서 너비 조절"]'));
  // Closed, the column takes no room and its handle is gone.
  expect(shell().style.getPropertyValue("--conversation-width")).toBe("0px");
  expect(handle().hidden).toBe(true);
  expect(shell().dataset.conversationDocked).toBe("false");
  await clickAnywhere('.workspace-header [aria-label="비서 열기"]');
  // Open, its title line takes the window's top right, where Windows keeps its caption buttons,
  // and, as with the rail, the Tab header's reveal gives way to the panel's own fold.
  expect(shell().dataset.conversationDocked).toBe("true");
  expect(
    container.querySelector('.conversation-dock [data-layout="dock"] .conversation-header'),
  ).not.toBeNull();
  expect(container.querySelector('.workspace-header [aria-label="비서 열기"]')).toBeNull();
  // The column is the 380px panel, on the window tone to the window's edge.
  expect(shell().style.getPropertyValue("--conversation-width")).toBe("380px");
  expect(handle().hidden).toBe(false);
  expect(handle().getAttribute("aria-valuenow")).toBe("380");

  // A right-docked panel grows as its handle moves left.
  await act(async () => {
    handle().dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, clientX: 1000, buttons: 1 }),
    );
  });
  expect(shell().dataset.conversationResizing).toBe("true");
  await act(async () => {
    window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 900 }));
  });
  expect(shell().style.getPropertyValue("--conversation-width")).toBe("480px");
  await act(async () => {
    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: 900 }));
  });
  expect(shell().dataset.conversationResizing).toBe("false");
  expect(window.localStorage.getItem("stoa.conversation.width")).toBe("480");

  // The arrow keys move the handle the way they point, within the panel's limits.
  await act(async () =>
    handle().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })),
  );
  expect(handle().getAttribute("aria-valuenow")).toBe("496");
  await act(async () =>
    handle().dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })),
  );
  expect(handle().getAttribute("aria-valuenow")).toBe("320");
  await act(async () =>
    handle().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })),
  );
  expect(handle().getAttribute("aria-valuenow")).toBe("320");

  // Double-clicking returns to the default, and the width belongs to this screen.
  await act(async () => handle().dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
  expect(window.localStorage.getItem("stoa.conversation.width")).toBe("380");

  // Its fold closes the column and brings the Tab header's reveal back.
  await clickAnywhere('.conversation-dock [aria-label="비서 숨기기"]');
  expect(shell().dataset.conversationDocked).toBe("false");
  expect(shell().style.getPropertyValue("--conversation-width")).toBe("0px");
  expect(container.querySelector('.workspace-header [aria-label="비서 열기"]')).not.toBeNull();
});

test("an empty Workspace keeps the desktop assistant and starts a Tab in that Workspace", async () => {
  const snapshot = await api.bootstrap();
  vi.mocked(api.bootstrap).mockResolvedValueOnce({
    ...snapshot,
    workspaceIndex: {
      ...snapshot.workspaceIndex,
      workspaceIds: [...snapshot.workspaceIndex.workspaceIds, "empty"],
    },
    workspaces: [
      ...snapshot.workspaces,
      { id: "empty", daemonId: "d1", name: "Workspace 3", revision: 0, tabIds: [] },
    ],
  });
  await remountApp();
  await clickAnywhere('.workspace-row[data-sortable-id="empty"] .workspace-heading > button');
  expect(container.querySelector("h1")?.textContent).toBe("탭이 없습니다");
  expect(container.querySelector(".workspace-header .tab-strip")).toBeNull();
  expect(document.title).toContain("워크스페이스 3");
  await resizeCompact(true);
  expect(container.querySelector(".mobile-shell-header strong")?.textContent).toBe(
    "워크스페이스 3",
  );
  await resizeCompact(false);

  await clickAnywhere('.workspace-header [aria-label="비서 열기"]');
  expect(container.querySelector(".app-shell")?.getAttribute("data-conversation-docked")).toBe(
    "true",
  );
  await clickAnywhere('.conversation-dock [aria-label="비서 숨기기"]');

  const create = [...container.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "새 터미널 탭",
  );
  await act(async () => required(create).click());
  await until(() => vi.mocked(api.mutate).mock.calls.length > 0);
  expect(api.mutate).toHaveBeenCalledWith(
    expect.objectContaining({
      command: expect.objectContaining({
        type: "tabCreate",
        workspaceId: "empty",
        sourcePaneId: null,
      }),
    }),
  );
});

test("desktop sidebar lists every Tab and Pane, idle Agents included, with each state", async () => {
  await replacePrimaryPaneLayout(["p1", "p4", "p5"]);
  const control = controlSocket();
  await act(async () =>
    control.receive({
      type: "agentStatuses",
      statuses: [
        { paneId: "p1", state: "completed" },
        { paneId: "p4", state: "running" },
        { paneId: "p5", state: "idle" },
        { paneId: "p2", state: "completed" },
      ],
    }),
  );

  const workspace = required(
    container.querySelector<HTMLElement>('.workspace-row[data-sortable-id="w1"]'),
  );
  const tabs = [...workspace.querySelectorAll<HTMLElement>(".tree-tab")];
  expect(tabs.map((item) => item.dataset.tabId)).toEqual(["t1", "t2"]);
  const splitTab = required(tabs[0]);
  const singleTab = required(tabs[1]);
  for (const tab of tabs) {
    expect(tab.querySelectorAll(":scope > .tree-item > .tree-target")).toHaveLength(1);
  }
  const panesByTab = tabs.map((tab) =>
    [...tab.querySelectorAll<HTMLElement>("[data-pane-row-id]")].map(
      (item) => item.dataset.paneRowId,
    ),
  );
  const rowsWithLeadingIcons = [...workspace.querySelectorAll(".tree-target")].flatMap((target) => {
    const title = required(target.querySelector("[data-identity-title]"));
    const leading = title.parentElement?.parentElement?.previousElementSibling;
    return leading?.matches("svg, :has(svg)") ? [title.getAttribute("data-identity-title")] : [];
  });
  expect({ panesByTab, rowsWithLeadingIcons }).toEqual({
    panesByTab: [["p1", "p4", "p5"], ["p2"]],
    rowsWithLeadingIcons: ["p1", "p4", "p5", "p2"],
  });
  // Sidebar rows use the monochrome mark, while the Pane header uses the color logo.
  expect(
    splitTab.querySelectorAll(
      '[data-pane-row-id] [data-provider-icon="codex"][fill="currentColor"]',
    ),
  ).toHaveLength(3);
  expect(
    view().querySelector('[data-pane-id="p1"] header [data-provider-icon="codex"] image'),
  ).not.toBeNull();
  expect(view().querySelector('[data-pane-id="p1"] header .lucide-bot')).toBeNull();
  const idle = required(splitTab.querySelector<HTMLElement>('[data-pane-row-id="p5"]'));
  expect(idle.textContent).toContain("Codex");
  expect(idle.querySelector(".agent-runtime-status")).toBeNull();
  expect(workspace.querySelectorAll(".agent-runtime-status")).toHaveLength(3);
  expect(workspace.querySelectorAll(".agent-runtime-status.running")).toHaveLength(1);
  expect(workspace.querySelectorAll(".agent-runtime-status.completed")).toHaveLength(2);
  expect(workspace.querySelector(".agent-runtime-status.idle")).toBeNull();

  const tabTarget = required(
    workspace.querySelector<HTMLButtonElement>('[aria-label="Tab 2 탭 열기, 패널 1개"]'),
  );
  expect(tabTarget.parentElement?.getAttribute("data-tree-surface")).toBe("rail");
  expect(tabTarget.classList.contains("h-(--tree-row-height)")).toBe(true);
  expect(tabTarget.className).toContain("text-control");
  const paneTarget = required(
    workspace.querySelector<HTMLButtonElement>(
      '[aria-label="Tab 1 탭의 2번 Codex 패널 열기, 실행 중"]',
    ),
  );
  expect(paneTarget.className).toContain("text-muted-foreground");

  await act(async () => tabTarget.click());
  await settle();
  expect(view().getAttribute("aria-labelledby")).toBe("tab-t2");
  expect(tabTarget.getAttribute("aria-current")).toBe("true");
  const singlePane = required(singleTab.querySelector<HTMLButtonElement>(".tree-pane button"));
  expect(singlePane.dataset.selected).toBe("true");
  expect(tabTarget.dataset.selected).toBeUndefined();

  await act(async () => paneTarget.click());
  await settle();
  expect(view().getAttribute("aria-labelledby")).toBe("tab-t1");
  expect(view().querySelector('[data-pane-id="p4"]')?.classList.contains("focused")).toBe(true);
  expect(paneTarget.dataset.selected).toBe("true");
  for (const target of splitTab.querySelectorAll<HTMLElement>(".tree-pane .tree-target")) {
    expect(target.dataset.openTab).toBe("true");
  }
  expect(singlePane.dataset.openTab).toBe("false");
  const splitTabRow = required(splitTab.querySelector<HTMLElement>(":scope > .tree-item > button"));
  expect(splitTabRow.getAttribute("aria-current")).toBe("true");
  expect(splitTabRow.dataset.selected).toBeUndefined();
  expect(workspace.querySelectorAll('.tree-target[data-selected="true"]')).toHaveLength(1);

  const activeTabSummary = required(
    container.querySelector<HTMLElement>('.tab-item[data-sortable-id="t1"] .agent-status-cluster'),
  );
  expect(activeTabSummary.getAttribute("aria-label")).toBe(
    "에이전트 2개 · 완료 1개, 실행 중 1개 · 읽지 않음 1개",
  );
  expect(activeTabSummary.querySelectorAll(".agent-runtime-status")).toHaveLength(2);
  // The capsule shows its Panes’ icons, its label, then its Agents’ state.
  const activeTab = required(activeTabSummary.closest<HTMLElement>('[role="tab"]'));
  const paneIcons = required(activeTab.querySelector<HTMLElement>(".tab-pane-icons"));
  const tabTitle = required(activeTab.querySelector('[data-identity-title="t1"]'));
  expect(paneIcons.querySelectorAll(".tab-pane-icon")).toHaveLength(
    view().querySelectorAll("[data-pane-id]").length,
  );
  expect(
    paneIcons.compareDocumentPosition(tabTitle) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(
    tabTitle.compareDocumentPosition(activeTabSummary) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(activeTab.lastElementChild?.contains(activeTabSummary)).toBe(true);
  expect(
    activeTabSummary.querySelector<HTMLElement>(".agent-runtime-status.completed")?.className,
  ).not.toContain("bg-surface");
  expect(
    activeTabSummary.querySelector<HTMLElement>(".agent-runtime-status.running")?.className,
  ).not.toContain("bg-surface");
  expect(
    activeTabSummary.querySelector<HTMLElement>(".agent-runtime-status.running")?.className,
  ).not.toContain("border-border");

  const paneStatus = required(
    view().querySelector<HTMLElement>('[data-pane-id="p1"] header .agent-runtime-status'),
  );
  expect(paneStatus.className).toContain("icon-only");
  expect(paneStatus.className).not.toContain("with-label");
  expect(paneStatus.querySelector(".sr-only")?.textContent).toBe("에이전트 완료 · 읽지 않음");
});

test("sidebar identifies waiting questions by Workspace, Tab, and Pane and opens the answer target", async () => {
  const control = controlSocket();
  await act(async () =>
    control.receive({
      type: "agentStatuses",
      statuses: [
        { paneId: "p1", state: "running", pendingQuestion: true },
        { paneId: "p2", state: "running" },
        { paneId: "p3", state: "running", pendingQuestion: true },
      ],
    }),
  );

  const first = required(
    container.querySelector<HTMLElement>('.workspace-row[data-sortable-id="w1"]'),
  );
  const second = required(
    container.querySelector<HTMLElement>('.workspace-row[data-sortable-id="w2"]'),
  );
  expect(first.querySelector(".workspace-heading > button")?.getAttribute("aria-label")).toContain(
    "질문 대기 1개",
  );
  expect(first.textContent).toContain("Tab 1");
  const firstAnswer = required(
    first.querySelector<HTMLButtonElement>(
      '[aria-label="Tab 1 탭의 1번 Codex 패널 열기, 질문 대기"]',
    ),
  );
  expect(firstAnswer.querySelector(".agent-runtime-status.question")?.className).toContain(
    "text-warning",
  );
  expect(first.querySelectorAll(".agent-runtime-status.question")).toHaveLength(1);
  expect(second.textContent).toContain("Tab 3");
  const answer = required(
    second.querySelector<HTMLButtonElement>(
      '[aria-label="Tab 3 탭의 1번 Codex 패널 열기, 질문 대기"]',
    ),
  );
  await act(async () => answer.click());
  await settle();
  expect(view().getAttribute("aria-labelledby")).toBe("tab-t3");
  expect(view().querySelector('[data-pane-id="p3"]')?.classList.contains("focused")).toBe(true);

  await act(async () =>
    control.receive({
      type: "agentStatus",
      status: { paneId: "p3", state: "running", pendingQuestion: false },
    }),
  );
  expect(second.querySelector(".agent-runtime-status.question")).toBeNull();
  expect(second.querySelector(".agent-runtime-status.running")).not.toBeNull();
  expect(first.querySelector(".agent-runtime-status.question")).not.toBeNull();
});

test("sidebar rows close their Workspace, Tab, or Pane with the same preconditions", async () => {
  await replacePrimaryPaneLayout(["p1", "p4"]);
  const workspace = required(
    container.querySelector<HTMLElement>('.workspace-row[data-sortable-id="w1"]'),
  );
  // Each row's close action sits in its own overlay, never inside the row's target.
  const paneRow = required(
    workspace.querySelector<HTMLElement>('[data-pane-row-id="p4"] > .tree-item'),
  );
  expect(paneRow.querySelector(".tree-target .tree-close")).toBeNull();
  const paneClose = required(
    paneRow.querySelector<HTMLButtonElement>(
      '.tree-actions [aria-label="Tab 1 탭의 2번 Codex 패널 닫기"]',
    ),
  );
  expect(paneClose.className).toContain("size-6");

  vi.mocked(api.mutate).mockClear();
  await act(async () => paneClose.click());
  await settle();
  expect(api.mutate).toHaveBeenLastCalledWith(
    expect.objectContaining({
      command: { type: "tabClosePane", tabId: "t1", paneId: "p4" },
      preconditions: [{ aggregate: { type: "tab", id: "t1" }, expectedRevision: 2 }],
    }),
  );

  // A split Tab's close names the Panes it takes with it.
  expect(
    workspace.querySelector(
      '[data-tab-id="t1"] > .tree-item [aria-label="Tab 1 탭 닫기 · 패널 2개 포함"]',
    ),
  ).not.toBeNull();
  await act(async () =>
    required(
      workspace.querySelector<HTMLButtonElement>(
        '[data-tab-id="t2"] > .tree-item [aria-label="Tab 2 탭 닫기"]',
      ),
    ).click(),
  );
  await settle();
  expect(api.mutate).toHaveBeenLastCalledWith(
    expect.objectContaining({
      command: { type: "tabDelete", tabId: "t2" },
      preconditions: [{ aggregate: { type: "tab", id: "t2" }, expectedRevision: 0 }],
    }),
  );

  await act(async () =>
    required(
      container.querySelector<HTMLButtonElement>(
        '.workspace-row[data-sortable-id="w2"] .workspace-heading [aria-label="Workspace B 워크스페이스 닫기"]',
      ),
    ).click(),
  );
  await settle();
  expect(api.mutate).toHaveBeenLastCalledWith(
    expect.objectContaining({
      command: { type: "workspaceDelete", workspaceId: "w2" },
    }),
  );
  // Nothing in the sidebar folds any more.
  expect(container.querySelector(".workspace-list .tree-target[aria-expanded]")).toBeNull();

  // A coarse-pointer rail keeps only the row menu visible, as the compact drawer does.
  await act(async () =>
    controlSocket().receive({
      type: "agentStatus",
      status: { paneId: "p1", state: "completed", completionKey: "k1", read: true, handled: false },
    }),
  );
  expect(workspace.querySelector(".tree-handle")).not.toBeNull();
  await setCoarsePointer(true);
  expect(workspace.querySelector(".tree-close")).toBeNull();
  expect(workspace.querySelector(".tree-handle")).toBeNull();
  expect(
    workspace.querySelector('[data-pane-row-id="p1"] .tree-actions [aria-label$="메뉴"]'),
  ).not.toBeNull();
  const workspaceMenu = required(
    workspace.querySelector<HTMLButtonElement>(
      '.workspace-heading .tree-actions [aria-label$="메뉴"]',
    ),
  );
  let finishClose:
    | ((value: { status: "applied"; sequence: number; revisions: [] }) => void)
    | undefined;
  vi.mocked(api.mutate).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishClose = resolve;
      }),
  );
  await act(async () => workspaceMenu.click());
  const closeItem = required(
    document.querySelector<HTMLElement>('[data-testid="item-command-close"]'),
  );
  await act(async () => closeItem.click());
  expect(workspaceMenu.disabled).toBe(true);
  expect(workspaceMenu.getAttribute("aria-busy")).toBe("true");
  finishClose?.({ status: "applied", sequence: 3, revisions: [] });
  await settle();
  await setCoarsePointer(false);
  expect(workspace.querySelector(".tree-close")).not.toBeNull();
});

test("sidebar shows the command a Terminal runs until its Daemon reports none", async () => {
  const control = controlSocket();
  await act(async () =>
    control.receive({
      type: "changeBatch",
      batch: {
        sequence: 2,
        changes: [
          {
            operation: "replace",
            aggregate: { type: "tab", id: "t2" },
            revision: 2,
            value: {
              type: "tab",
              value: {
                id: "t2",
                workspaceId: "w1",
                name: "Tab 2",
                revision: 2,
                layout: { type: "leaf", paneId: "term" },
                panes: { term: { id: "term", content: { type: "terminal" } } },
              },
            },
          },
        ],
      },
    }),
  );
  await settle();
  const row = () =>
    required(
      container.querySelector<HTMLElement>(
        '.workspace-row [data-pane-row-id="term"] > .tree-item > button',
      ),
    );
  expect(row().getAttribute("aria-label")).toBe("Tab 2 탭의 1번 터미널 패널 열기");
  expect(row().querySelector(".terminal-activity")).toBeNull();

  await act(async () =>
    control.receive(
      fixture.sealedRuntimeReport("d1", "runtime.terminalCommands", [
        { paneId: "term", command: "cargo" },
      ]),
    ),
  );
  // The report is opened before it applies.
  await vi.waitFor(() =>
    expect(row().getAttribute("aria-label")).toBe("Tab 2 탭의 1번 터미널 패널 열기, cargo 실행 중"),
  );
  expect(row().querySelector(".terminal-activity")?.textContent).toBe("cargo");

  expect(
    container
      .querySelector('.workspace-row[data-sortable-id="w1"] .workspace-heading > button')
      ?.getAttribute("aria-label"),
  ).toContain("실행 중인 명령 1개");

  await act(async () =>
    control.receive(fixture.sealedRuntimeReport("d1", "runtime.terminalCommands", [])),
  );
  await vi.waitFor(() => expect(row().querySelector(".terminal-activity")).toBeNull());
  expect(row().getAttribute("aria-label")).toBe("Tab 2 탭의 1번 터미널 패널 열기");
});

test("plus creates an automatically named workspace with its first terminal on the only Host", async () => {
  const createButton = required(
    container.querySelector<HTMLButtonElement>('button[aria-label="새 워크스페이스"]'),
  );
  await act(async () => createButton.click());
  await settle();

  const createRequest = required(vi.mocked(api.mutate).mock.calls.at(-1)?.[0]);
  expect(createRequest.command).toMatchObject({
    type: "workspaceCreate",
    daemonId: "d1",
    name: "Workspace 1",
  });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  if (createRequest.command.type !== "workspaceCreate") throw new Error("missing creation");
  const { workspaceId, tabId, paneId } = createRequest.command;
  const control = controlSocket();
  await act(async () =>
    control.receive({
      type: "changeBatch",
      batch: {
        sequence: 2,
        changes: [
          {
            operation: "replace",
            aggregate: { type: "workspaceIndex" },
            revision: 1,
            value: {
              type: "workspaceIndex",
              value: { revision: 1, workspaceIds: ["w1", "w2", workspaceId] },
            },
          },
          {
            operation: "replace",
            aggregate: { type: "workspace", id: workspaceId },
            revision: 0,
            value: {
              type: "workspace",
              value: {
                id: workspaceId,
                daemonId: "d1",
                name: "Workspace 1",
                revision: 0,
                tabIds: [tabId],
              },
            },
          },
          {
            operation: "replace",
            aggregate: { type: "tab", id: tabId },
            revision: 0,
            value: {
              type: "tab",
              value: {
                id: tabId,
                workspaceId,
                name: "Terminal",
                revision: 0,
                layout: { type: "leaf", paneId },
                panes: { [paneId]: { id: paneId, content: { type: "terminal" } } },
              },
            },
          },
        ],
      },
    }),
  );
  await until(() => Boolean(container.querySelector(`[data-pane-id="${paneId}"]`)));
  expect(
    container.querySelector('.workspace-heading [aria-label^="워크스페이스 1,"]')?.textContent,
  ).toBe("워크스페이스 1");
  expect(container.querySelector(".tab-list [aria-current=page]")?.textContent).toContain("터미널");
  const terminalPane = required(container.querySelector<HTMLElement>(`[data-pane-id="${paneId}"]`));
  const terminalHeader = required(terminalPane.querySelector("header"));
  // The header shares its Pane sheet; nothing divides it from the Terminal below.
  expect(
    ["bg-surface", "text-muted-foreground"].every((name) =>
      terminalHeader.classList.contains(name),
    ),
  ).toBe(true);
  expect(terminalHeader.classList).not.toContain("border-b");
  const terminalAction = required(
    terminalPane.querySelector<HTMLButtonElement>('[aria-label="좌우 분할"]'),
  );
  expect(terminalAction.className).toContain(
    "text-muted-foreground hover:bg-interactive-hover hover:text-foreground",
  );
  expect(terminalAction.className).not.toContain("--terminal");
});

test("sidebar Pane rows mark automation, agent and Assistant origins in tree and In progress views", async () => {
  const control = controlSocket();
  await act(async () =>
    control.receive({
      type: "changeBatch",
      batch: {
        sequence: 2,
        changes: [
          {
            operation: "replace",
            aggregate: { type: "tab", id: "t1" },
            revision: 1,
            value: {
              type: "tab",
              value: {
                id: "t1",
                workspaceId: "w1",
                name: "Tab 1",
                revision: 1,
                layout: {
                  type: "split",
                  axis: "horizontal",
                  ratio: 5000,
                  first: { type: "leaf", paneId: "p1" },
                  second: {
                    type: "split",
                    axis: "vertical",
                    ratio: 5000,
                    first: { type: "leaf", paneId: "p4" },
                    second: {
                      type: "split",
                      axis: "vertical",
                      ratio: 5000,
                      first: { type: "leaf", paneId: "p5" },
                      second: { type: "leaf", paneId: "p6" },
                    },
                  },
                },
                panes: {
                  p1: {
                    id: "p1",
                    content: { type: "rootAgent", provider: "codex", providerSessionId: "s1" },
                  },
                  p4: {
                    id: "p4",
                    content: {
                      type: "rootAgent",
                      provider: "claude",
                      providerSessionId: "s4",
                      origin: { type: "job", jobId: "job-daily", jobName: "매일 아침 리포트" },
                    },
                  },
                  p5: {
                    id: "p5",
                    content: {
                      type: "rootAgent",
                      provider: "codex",
                      providerSessionId: "s5",
                      origin: { type: "agent", paneId: "p1" },
                    },
                  },
                  p6: {
                    id: "p6",
                    content: {
                      type: "rootAgent",
                      provider: "codex",
                      providerSessionId: "s6",
                      origin: { type: "assistant" },
                    },
                  },
                },
              },
            },
          },
        ],
      },
    }),
  );
  await act(async () =>
    control.receive({
      type: "agentStatuses",
      statuses: [
        { paneId: "p1", state: "idle" },
        { paneId: "p4", state: "completed" },
        { paneId: "p5", state: "running" },
        { paneId: "p6", state: "idle" },
      ],
    }),
  );

  const manualRow = required(container.querySelector<HTMLElement>('[data-pane-row-id="p1"]'));
  expect(manualRow.querySelector('[data-slot="pane-origin"]')).toBeNull();

  const jobRow = required(container.querySelector<HTMLElement>('[data-pane-row-id="p4"]'));
  expect(jobRow.querySelector('[data-slot="pane-origin"]')?.getAttribute("data-origin")).toBe(
    "job",
  );
  expect(jobRow.querySelector("button")?.getAttribute("aria-label")).toContain(
    "자동화가 연 패널 · 매일 아침 리포트",
  );

  const agentRow = required(container.querySelector<HTMLElement>('[data-pane-row-id="p5"]'));
  expect(agentRow.querySelector('[data-slot="pane-origin"]')?.getAttribute("data-origin")).toBe(
    "agent",
  );
  expect(agentRow.querySelector("button")?.getAttribute("aria-label")).toContain(
    "다른 에이전트가 연 패널 · Codex",
  );

  const assistantRow = required(container.querySelector<HTMLElement>('[data-pane-row-id="p6"]'));
  expect(assistantRow.querySelector('[data-slot="pane-origin"]')?.getAttribute("data-origin")).toBe(
    "assistant",
  );
  expect(assistantRow.querySelector("button")?.getAttribute("aria-label")).toContain(
    "비서가 연 패널",
  );

  // Switch to In progress view and verify origin captions appear in the metadata line.
  const progressTab = required(
    container.querySelector<HTMLButtonElement>('button[aria-label^="진행 중"]'),
  );
  await act(async () => progressTab.click());
  await settle();

  const progressList = required(container.querySelector('[data-slot="sidebar-progress"]'));
  const progressJob = required(progressList.querySelector('[data-pane-row-id="p4"]'));
  expect(progressJob.querySelector('[data-slot="pane-origin"]')?.textContent).toBe(
    "매일 아침 리포트",
  );
  const progressAgent = required(progressList.querySelector('[data-pane-row-id="p5"]'));
  expect(progressAgent.querySelector('[data-slot="pane-origin"]')?.textContent).toBe("Codex");
});
