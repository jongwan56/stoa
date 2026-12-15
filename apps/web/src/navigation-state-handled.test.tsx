// @vitest-environment jsdom
// Completions that still wait on the user: marking them handled, and moving on to the next one.

import { expect, test, vi } from "vitest";
import { api } from "./api";
import type { AgentPaneStatus } from "./generated/v3-server-message.schema";
import { act } from "./test-support/act";
import {
  clickAnywhere,
  container,
  controlSocket,
  installAppHarness,
  remountApp,
  required,
  resizeCompact,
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

installAppHarness();

async function shortcut(code: string, key: string) {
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
      new KeyboardEvent("keydown", { code, key, bubbles: true, cancelable: true }),
    );
  });
  await settle();
}

const paneRow = (pane: number) =>
  required(
    container.querySelector<HTMLElement>(
      `.workspace-sidebar [data-pane-row-id="p${pane}"] > .tree-item`,
    ),
  );
const rowLabel = (tab: number) =>
  required(paneRow(tab).querySelector<HTMLElement>(":scope > button")).getAttribute("aria-label");
const handleButton = (tab: number) =>
  paneRow(tab).querySelector<HTMLButtonElement>(
    `[aria-label="Tab ${tab} 탭의 1번 Codex 패널 처리됨으로 표시"]`,
  );

test("unread, read-waiting, and handled completions distinguish icons, buttons, menus, and shortcuts", async () => {
  const handle = vi.fn(
    async (paneId: string, completionKey: string, handled: boolean): Promise<AgentPaneStatus> => ({
      paneId,
      state: "completed",
      completionKey,
      read: true,
      handled,
    }),
  );
  const setRead = vi.fn(
    async (paneId: string, completionKey: string, read: boolean): Promise<AgentPaneStatus> => ({
      paneId,
      state: "completed",
      completionKey,
      read,
      handled: false,
      ...(read ? { notificationCursor: null } : { notificationCursor: 7 }),
    }),
  );
  Object.assign(api, { handleAgentOutcome: handle, setAgentOutcomeRead: setRead });
  const control = controlSocket();
  await act(async () =>
    control.receive({
      type: "agentStatuses",
      statuses: [
        { paneId: "p1", state: "completed", completionKey: "k1", read: true },
        { paneId: "p2", state: "completed", completionKey: "k2" },
        { paneId: "p3", state: "completed", completionKey: "k3", read: true, handled: true },
      ],
    }),
  );

  expect(rowLabel(1)).toBe("Tab 1 탭의 1번 Codex 패널 열기, 완료 · 처리 대기");
  expect(rowLabel(2)).toBe("Tab 2 탭의 1번 Codex 패널 열기, 완료 · 읽지 않음");
  expect(rowLabel(3)).toBe("Tab 3 탭의 1번 Codex 패널 열기, 완료 · 처리됨");
  // Unread is a primary ring-dot; read-but-unhandled is a hollow muted ring; handled draws nothing.
  const statusIcon = (tab: number) =>
    paneRow(tab).querySelector<HTMLElement>(".agent-runtime-status");
  expect(statusIcon(1)?.className).toContain("text-muted-foreground");
  expect(statusIcon(1)?.className).not.toContain("text-primary");
  expect(statusIcon(1)?.querySelector(".agent-status-read")).not.toBeNull();
  expect(statusIcon(2)?.className).toContain("text-primary");
  expect(statusIcon(2)?.querySelector(".agent-status-unread")).not.toBeNull();
  expect(statusIcon(3)).toBeNull();
  // Sidebar rows and headers offer handle (CircleCheck) directly; read/unread live in item menus.
  expect(handleButton(1)).not.toBeNull();
  expect(handleButton(1)?.querySelector(".lucide-circle-check")).not.toBeNull();
  expect(handleButton(2)).not.toBeNull();
  expect(handleButton(2)?.querySelector(".lucide-circle-check")).not.toBeNull();
  expect(handleButton(3)).toBeNull();
  expect(
    view().querySelector('[data-pane-id="p1"] header [aria-label="읽음으로 표시"]'),
  ).toBeNull();
  expect(
    view().querySelector('[data-pane-id="p1"] header [aria-label="처리됨으로 표시"]'),
  ).not.toBeNull();

  // Marking p1 handled removes its icon and header handle button.
  await act(async () => required(handleButton(1)).click());
  await settle();
  expect(handle).toHaveBeenLastCalledWith("p1", "k1", true);
  expect(rowLabel(1)).toBe("Tab 1 탭의 1번 Codex 패널 열기, 완료 · 처리됨");
  expect(handleButton(1)).toBeNull();
  expect(statusIcon(1)).toBeNull();
  expect(
    container.querySelectorAll('.tab-item[data-sortable-id="t1"] .agent-runtime-status'),
  ).toHaveLength(0);
  expect(
    view().querySelector('[data-pane-id="p1"] header [aria-label="처리됨으로 표시"]'),
  ).toBeNull();

  // Next attention jumps to the unread Pane in Tab 2, whose header offers handle only (no read button).
  await shortcut("Semicolon", ";");
  expect(view().getAttribute("aria-labelledby")).toBe("tab-t2");
  expect(
    view().querySelector('[data-pane-id="p2"] header [aria-label="읽음으로 표시"]'),
  ).toBeNull();
  expect(
    view().querySelector('[data-pane-id="p2"] header [aria-label="처리됨으로 표시"]'),
  ).not.toBeNull();

  // Marking p2 read via the Pane menu moves it to read-waiting (keeping it open and handleable).
  const openPaneMenu = async () => {
    const paneMenu = required(
      view().querySelector<HTMLButtonElement>('[data-pane-id="p2"] .pane-menu-action'),
    );
    await act(async () => paneMenu.click());
    return required(
      document.querySelector<HTMLElement>('[data-testid="item-menu-pane-header-menu"][data-open]'),
    );
  };
  let menu = await openPaneMenu();
  const readItem = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) =>
    item.textContent?.includes("읽음으로 표시"),
  );
  await act(async () => required(readItem).click());
  await until(() => document.querySelector('[role="menu"]') === null);
  await settle();
  expect(setRead).toHaveBeenLastCalledWith("p2", "k2", true);
  expect(rowLabel(2)).toBe("Tab 2 탭의 1번 Codex 패널 열기, 완료 · 처리 대기");
  expect(handleButton(2)).not.toBeNull();

  // From the Pane menu, marking p2 unread brings it back to unread.
  menu = await openPaneMenu();
  const unreadItem = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) =>
    item.textContent?.includes("읽지 않음으로 표시"),
  );
  await act(async () => required(unreadItem).click());
  await until(() => document.querySelector('[role="menu"]') === null);
  await settle();
  expect(setRead).toHaveBeenLastCalledWith("p2", "k2", false);
  expect(rowLabel(2)).toBe("Tab 2 탭의 1번 Codex 패널 열기, 완료 · 읽지 않음");

  // Handling with the shortcut marks p2 handled and read.
  await shortcut("KeyJ", "j");
  expect(handle).toHaveBeenLastCalledWith("p2", "k2", true);
  expect(rowLabel(2)).toBe("Tab 2 탭의 1번 Codex 패널 열기, 완료 · 처리됨");
});

test("progress keeps read work in one flat list across layouts", async () => {
  Object.assign(api, {
    handleAgentOutcome: vi.fn(
      async (
        paneId: string,
        completionKey: string,
        handled: boolean,
      ): Promise<AgentPaneStatus> => ({
        paneId,
        state: "completed",
        completionKey,
        read: true,
        handled,
      }),
    ),
    setAgentOutcomeRead: vi.fn(
      async (paneId: string, completionKey: string, read: boolean): Promise<AgentPaneStatus> => ({
        paneId,
        state: "completed",
        completionKey,
        read,
        handled: false,
      }),
    ),
  });
  const now = Date.now();
  const completedAt = now - 15 * 60_000;
  const control = controlSocket();
  await act(async () =>
    control.receive({
      type: "agentStatuses",
      statuses: [
        {
          paneId: "p1",
          state: "running",
          pendingQuestion: true,
          pendingQuestionSince: now - 3_600_000,
        },
        { paneId: "p2", state: "completed", completionKey: "k2", completedAt, read: false },
        { paneId: "p3", state: "running", runningSince: now - 7 * 60_000 },
      ],
    }),
  );
  const rail = required(container.querySelector(".workspace-sidebar"));
  const pills = rail.querySelectorAll<HTMLButtonElement>(
    'fieldset[aria-label="워크스페이스"] button[aria-pressed]',
  );
  expect(pills).toHaveLength(2);
  const progressPill = required(pills[1]);
  const tabs = () =>
    [...rail.querySelectorAll<HTMLElement>(".tree-tab")].map((item) => item.dataset.tabId);
  const panes = (surface: ParentNode) =>
    [...surface.querySelectorAll<HTMLElement>("[data-pane-row-id]")].map(
      (row) => row.dataset.paneRowId,
    );
  expect(progressPill.getAttribute("aria-label")).toBe("진행 중 3개");
  expect(progressPill.getAttribute("aria-pressed")).toBe("false");
  expect(tabs()).toEqual(["t1", "t2", "t3"]);

  expect(panes(rail)).toEqual(["p1", "p2", "p3"]);
  expect(progressPill.querySelector('[data-slot="attention-dot"]')).not.toBeNull();
  await act(async () => progressPill.click());
  expect(tabs()).toEqual([]);
  expect(panes(rail)).toEqual(["p1", "p2", "p3"]);
  expect(progressPill.querySelector('[data-slot="attention-dot"]')).toBeNull();
  const rowText = (id: string) => rail.querySelector(`[data-pane-row-id="${id}"]`)?.textContent;
  expect(rowText("p1")).toContain("1시간째 대기");
  expect(rowText("p2")).toContain("Workspace A");
  expect(rowText("p2")).toContain("15분 전");
  expect(rowText("p3")).toContain("7분째");
  expect(window.localStorage.getItem("stoa.sidebar.filter")).toBe("progress");
  const next = required(
    rail.querySelector<HTMLButtonElement>('[aria-label="다음 확인할 에이전트"]'),
  );
  await act(async () => next.click());
  await until(() => view().getAttribute("aria-labelledby") === "tab-t2");

  // Marking p2 read reduces the unread count while keeping it in progress.
  await act(async () =>
    controlSocket().receive({
      type: "agentStatus",
      status: { paneId: "p2", state: "completed", completionKey: "k2", completedAt, read: true },
    }),
  );
  expect(rowText("p2")).toContain("15분 전");
  expect(progressPill.getAttribute("aria-description")).toBe("읽지 않음 1개");
  expect(panes(rail)).toEqual(["p1", "p3", "p2"]);
  expect(progressPill.getAttribute("aria-pressed")).toBe("true");

  await act(async () =>
    controlSocket().receive({
      type: "agentStatus",
      status: {
        paneId: "p3",
        state: "completed",
        read: true,
        backgroundTasks: [{ id: "job", kind: "local_bash", description: "Check" }],
      },
    }),
  );
  expect(progressPill.getAttribute("aria-label")).toBe("진행 중 3개");

  // Handling read-waiting p2 removes it from progress while remaining open in the stage.
  await act(async () => required(handleButton(2)).click());
  await until(() => panes(rail).join() === "p1,p3");
  expect(view().getAttribute("aria-labelledby")).toBe("tab-t2");
  expect(progressPill.getAttribute("aria-label")).toBe("진행 중 2개");
  expect(progressPill.getAttribute("aria-pressed")).toBe("true");

  await resizeCompact(true);
  await clickAnywhere(".mobile-brand-trigger");
  const drawerContent = required(document.querySelector('[data-slot="drawer-content"]'));
  expect(panes(drawerContent)).toEqual(["p1", "p3"]);
  const drawerPills = drawerContent.querySelectorAll<HTMLButtonElement>(
    'fieldset[aria-label="워크스페이스"] button[aria-pressed]',
  );
  expect(drawerPills).toHaveLength(2);
  const compactProgress = required(drawerPills[1]);
  expect(compactProgress.getAttribute("aria-label")).toBe("진행 중 2개");
  expect(compactProgress.getAttribute("aria-pressed")).toBe("true");
  await act(async () => required(drawerPills[0]).click());
  expect(compactProgress.getAttribute("aria-pressed")).toBe("false");
  expect(window.localStorage.getItem("stoa.sidebar.filter")).toBe("all");
  await resizeCompact(false);
  expect(progressPill.getAttribute("aria-pressed")).toBe("false");
  expect(tabs()).toEqual(["t1", "t2", "t3"]);
});

test("the arrow and shortcut advance only through pending questions and unread results on this Host", async () => {
  const snapshot = await api.bootstrap();
  vi.mocked(api.bootstrap).mockResolvedValueOnce({
    ...snapshot,
    daemons: [...snapshot.daemons, { id: "d2", name: "Other Host", revision: 0, status: "online" }],
    workspaces: snapshot.workspaces.map((workspace) =>
      workspace.id === "w2" ? { ...workspace, daemonId: "d2" } : workspace,
    ),
  });
  await remountApp();

  const action = '[aria-label="다음 확인할 에이전트"]';
  const drawer = '[data-slot="drawer-content"]';
  const rail = required(container.querySelector(".workspace-sidebar"));
  const currentTab = () => view().id;
  const first: AgentPaneStatus = {
    paneId: "p1",
    state: "completed",
    completionKey: "k1",
    completedAt: 100,
  };
  const setStatuses = async (second: AgentPaneStatus, read = false) => {
    await act(async () =>
      controlSocket().receive({
        type: "agentStatuses",
        statuses: [
          { ...first, read },
          second,
          { paneId: "p3", state: "running", pendingQuestion: true },
        ],
      }),
    );
  };
  await setStatuses({ paneId: "p2", state: "idle" }, false);
  expect(rail.querySelector('[aria-description="읽지 않음 1개"]')).not.toBeNull();
  expect(rail.querySelector('[aria-label="진행 중 1개"]')).not.toBeNull();
  expect(rail.querySelector(action)).toBeNull();
  await shortcut("Semicolon", ";");
  expect(currentTab()).toBe("tab-panel-t1");

  // With both p1 and p2 unread, the shortcut cycles between them; once p1 is read, only p2 remains.
  await setStatuses(
    { paneId: "p2", state: "failed", completionKey: "k2", completedAt: 200, read: false },
    false,
  );
  expect(rowLabel(1)).toContain("읽지 않음");
  expect(rowLabel(2)).toContain("읽지 않음");
  expect(rail.querySelector(action)).not.toBeNull();
  await shortcut("Semicolon", ";");
  expect(currentTab()).toBe("tab-panel-t2");
  await shortcut("Semicolon", ";");
  expect(currentTab()).toBe("tab-panel-t1");

  // Reading p1 takes it out of unread attention while keeping it in progress.
  await act(async () =>
    controlSocket().receive({ type: "agentStatus", status: { ...first, read: true } }),
  );
  expect(rowLabel(1)).toContain("처리 대기");
  expect(rail.querySelector('[aria-description="읽지 않음 1개"]')).not.toBeNull();
  expect(rail.querySelector('[aria-label="진행 중 2개"]')).not.toBeNull();
  await shortcut("Semicolon", ";");
  expect(currentTab()).toBe("tab-panel-t2");
  // Now already on the only unread Pane on this Host, so advancing stays put and the arrow hides.
  expect(rail.querySelector(action)).toBeNull();
  await shortcut("Semicolon", ";");
  expect(currentTab()).toBe("tab-panel-t2");

  // Compact drawer arrow navigates to another unread Pane too.
  await setStatuses(
    { paneId: "p2", state: "failed", completionKey: "k2", completedAt: 200, read: false },
    false,
  );
  await resizeCompact(true);
  await clickAnywhere(".mobile-brand-trigger");
  await clickAnywhere(`${drawer} ${action}`);
  expect(currentTab()).toBe("tab-panel-t1");

  await setStatuses({ paneId: "p2", state: "idle" }, true);
  await clickAnywhere(".mobile-brand-trigger");
  // With nothing unread on this Host the dot is gone, and Next attention with it.
  const compactDrawer = required(document.querySelector(drawer));
  expect(compactDrawer.querySelector('[aria-label="진행 중 1개"]')).not.toBeNull();
  expect(compactDrawer.querySelector('[data-slot="attention-dot"]')).toBeNull();
  expect(compactDrawer.querySelector(action)).toBeNull();
});

test("Root Agent Pane headers toggle completion notifications and sync updates from the Server", async () => {
  const update = vi.fn(
    async (paneId: string, notifications: "all" | "questions"): Promise<AgentPaneStatus> => ({
      paneId,
      state: "idle",
      pendingQuestion: false,
      read: false,
      notifications,
    }),
  );
  Object.assign(api, { setPaneNotifications: update });
  const control = controlSocket();

  const muteButton = () =>
    view().querySelector<HTMLButtonElement>(
      '[data-pane-id="p1"] header [aria-label="완료 알림 끄기"]',
    );
  const unmuteButton = () =>
    view().querySelector<HTMLButtonElement>(
      '[data-pane-id="p1"] header [aria-label="완료 알림 켜기"]',
    );

  // Desktop headers keep completion notifications quiet while enabled, and expose the toggle in the Pane menu.
  expect(muteButton()).toBeNull();
  expect(unmuteButton()).toBeNull();

  const menuButton = required(
    view().querySelector<HTMLButtonElement>('[data-pane-id="p1"] .pane-menu-action'),
  );
  await act(async () => menuButton.click());
  const menu = required(
    document.querySelector<HTMLElement>('[data-testid="item-menu-pane-header-menu"][data-open]'),
  );
  const muteItem = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) =>
    item.textContent?.includes("완료 알림 끄기"),
  );
  await act(async () => required(muteItem).click());
  await settle();
  expect(update).toHaveBeenLastCalledWith("p1", "questions");
  expect(muteButton()).toBeNull();
  expect(unmuteButton()?.className).toContain("pane-notifications-muted");

  // Server status updates switch it back on across clients.
  await act(async () =>
    control.receive({
      type: "agentStatus",
      status: {
        paneId: "p1",
        state: "idle",
        pendingQuestion: false,
        read: false,
        notifications: "all",
      },
    }),
  );
  await settle();
  expect(muteButton()).toBeNull();
  expect(unmuteButton()).toBeNull();
});
