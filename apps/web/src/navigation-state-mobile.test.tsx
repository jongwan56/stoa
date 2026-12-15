// @vitest-environment jsdom
// The compact layout: its header, drawers, Pane selection, menus and page swipes.

import { expect, test, vi } from "vitest";
import { text } from "@/i18n/text";
import { api } from "./api";
import { act } from "./test-support/act";
import {
  click,
  clickAnywhere,
  container,
  controlSocket,
  dispatchPointer,
  focusPane,
  installAppHarness,
  ready,
  remountApp,
  replacePrimaryPaneLayout,
  required,
  resizeCompact,
  selectedMobilePane,
  settle,
  snapshot,
  socket,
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

test("mobile header keeps its controls and moves history into the Workspace drawer", async () => {
  await click(".tab-list button", "Tab 2");
  await resizeCompact(true);
  const header = required(container.querySelector<HTMLElement>(".mobile-shell-header"));
  expect(header.querySelector('[aria-label="뒤로가기"]')).toBeNull();
  expect(header.querySelector('[aria-label="패널 분할"]')).toBeNull();
  expect(
    [...header.querySelectorAll("button")].map((button) => button.getAttribute("aria-label")),
  ).toEqual(["워크스페이스 전환", "패널 전환", "현재 패널 메뉴", "비서 열기"]);
  await clickAnywhere(".mobile-brand-trigger");
  await clickAnywhere('[data-slot="drawer-content"] [aria-label="뒤로가기"]');
  expect(view().id).toBe("tab-panel-t1");
  await clickAnywhere(".mobile-brand-trigger");
  const back = required(
    document.querySelector<HTMLButtonElement>(
      '[data-slot="drawer-content"] [aria-label="뒤로가기"]',
    ),
  );
  const forward = required(
    document.querySelector<HTMLButtonElement>(
      '[data-slot="drawer-content"] [aria-label="앞으로가기"]',
    ),
  );
  expect(back.disabled).toBe(true);
  expect(forward.disabled).toBe(false);
  expect(back.textContent).toBe("");
  expect(forward.textContent).toBe("");
  expect(back.querySelector("svg")).not.toBeNull();
  expect(forward.querySelector("svg")).not.toBeNull();
  await act(async () => forward.click());
  await settle();
  expect(view().id).toBe("tab-panel-t2");
  expect(document.querySelector('[data-slot="drawer-content"][data-open]')).toBeNull();
  // The Assistant slides in from the trailing edge, as the Workspace drawer does from the leading one.
  await clickAnywhere('.mobile-shell-header [aria-label="비서 열기"]');
  expect(
    document.querySelector(
      '[data-slot="drawer-content"][data-side="right"] [data-testid="conversation-panel"]',
    ),
  ).not.toBeNull();
});

test("mobile Tab title sorting sends the same reorder command and keeps the drawer open", async () => {
  await resizeCompact(true);
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (
    this: HTMLElement,
  ) {
    const top = this.dataset.sortableId === "t2" ? 120 : 0;
    const height = this.dataset.sortableId ? 120 : 600;
    return {
      x: 0,
      y: top,
      width: 300,
      height,
      top,
      left: 0,
      bottom: top + height,
      right: 300,
      toJSON() {},
    };
  });
  await clickAnywhere(".mobile-brand-trigger");
  const handle = required(
    document.querySelector<HTMLButtonElement>(
      '[data-side="left"] [data-sortable-id="t1"] .tree-target',
    ),
  );
  await act(async () => handle.focus());
  for (const code of ["Space", "ArrowDown", "Space"]) {
    await act(async () =>
      handle.dispatchEvent(
        new KeyboardEvent("keydown", {
          code,
          key: code === "Space" ? " " : code,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    await settle();
    if (code === "ArrowDown") {
      const preview = required(document.querySelector("[inert] .tree-tab .tree-target"));
      expect(preview.closest('[data-slot="drawer-content"]')).toBeNull();
    }
  }
  expect(api.mutate).toHaveBeenCalledWith(
    expect.objectContaining({
      command: { type: "tabReorder", workspaceId: "w1", tabId: "t1", position: 1 },
    }),
  );
  expect(document.querySelector('[data-slot="drawer-content"]')).not.toBeNull();
});

test("touch pointer movement cannot bypass the long press on mobile workspace rows", async () => {
  await resizeCompact(true);
  await clickAnywhere(".mobile-brand-trigger");
  const handle = required(
    document.querySelector<HTMLButtonElement>('[data-side="left"] .workspace-heading .tree-target'),
  );
  await act(async () => {
    const down = new PointerEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      buttons: 1,
      clientX: 200,
      clientY: 100,
    });
    Object.defineProperties(down, {
      pointerType: { value: "touch" },
      pointerId: { value: 1 },
      isPrimary: { value: true },
    });
    handle.dispatchEvent(down);
    dispatchPointer(document, "pointermove", { buttons: 1, clientX: 100, clientY: 130 });
  });
  expect(document.querySelector(".sortable-dragging")).toBeNull();
  expect(api.mutate).not.toHaveBeenCalled();
});

function navigationRows(surface: Element) {
  return [...surface.querySelectorAll(".tree-target, .tree-empty")].map((row) => {
    const status = row.querySelector(".agent-runtime-status");
    const command = row.querySelector(".terminal-activity");
    const icon = row.querySelector("svg");
    const identity = row.querySelector("[data-identity-title]");
    return {
      level: row.matches(".tree-empty")
        ? "empty"
        : row.closest(".tab-panes")
          ? "pane"
          : row.closest(".workspace-tabs")
            ? "tab"
            : "workspace",
      id: identity?.getAttribute("data-identity-title"),
      title: identity?.textContent ?? row.textContent,
      name: row.getAttribute("aria-label"),
      current: row.getAttribute("aria-current"),
      openTab: row.getAttribute("data-open-tab"),
      selected: row.getAttribute("data-selected"),
      attention: row.getAttribute("data-attention"),
      reason: row.querySelector('[data-slot="attention-word"]')?.textContent ?? null,
      typography: [...row.classList].filter((name) => /(?:^|:)(?:text|font)-/.test(name)),
      icon: icon && {
        provider: icon.getAttribute("data-provider-icon"),
        kind: icon.getAttribute("class"),
        fill: icon.getAttribute("fill"),
      },
      status: status?.className,
      command: command?.textContent,
      runningDot: command?.querySelector('[aria-hidden="true"]')?.className,
    };
  });
}

test("the drawer and rail show the same ordered navigation rows in both views", async () => {
  const initial = await api.bootstrap();
  vi.mocked(api.bootstrap).mockResolvedValueOnce({
    ...initial,
    workspaceIndex: {
      ...initial.workspaceIndex,
      workspaceIds: [...initial.workspaceIndex.workspaceIds, "empty"],
    },
    workspaces: [
      ...initial.workspaces,
      { id: "empty", daemonId: "d1", name: "Workspace 3", revision: 0, tabIds: [] },
    ],
  });
  await remountApp();
  await replacePrimaryPaneLayout(["p1", "p4"]);
  await act(async () => {
    const control = controlSocket();
    control.receive({
      type: "changeBatch",
      batch: {
        sequence: 3,
        changes: [
          {
            operation: "replace",
            aggregate: { type: "tab", id: "t3" },
            revision: 3,
            value: {
              type: "tab",
              value: {
                id: "t3",
                workspaceId: "w2",
                name: "Workspace B: Build",
                revision: 3,
                layout: {
                  type: "split",
                  axis: "horizontal",
                  ratio: 5000,
                  first: { type: "leaf", paneId: "p3" },
                  second: { type: "leaf", paneId: "p5" },
                },
                panes: {
                  p3: { id: "p3", content: { type: "terminal" } },
                  p5: { id: "p5", content: { type: "rootAgent", provider: "claude" } },
                },
              },
            },
          },
        ],
      },
    });
    control.receive({
      type: "agentStatuses",
      statuses: [
        { paneId: "p1", state: "failed" },
        { paneId: "p4", state: "running" },
        { paneId: "p2", state: "running", pendingQuestion: true },
        { paneId: "p5", state: "interrupted" },
      ],
    });
    control.receive(
      fixture.sealedRuntimeReport("d1", "runtime.terminalCommands", [
        { paneId: "p3", command: "cargo" },
      ]),
    );
  });
  // The report is opened before it applies.
  await vi.waitFor(() =>
    expect(container.querySelector(".workspace-sidebar .terminal-activity")?.textContent).toBe(
      "cargo",
    ),
  );
  const snapshot = async (surface: Element) => {
    const filters = surface.querySelectorAll<HTMLButtonElement>(
      ".sidebar-views button[aria-pressed]",
    );
    expect(filters).toHaveLength(2);
    const progress = required(filters[1]);
    expect(progress.getAttribute("aria-label")).toBe("진행 중 4개");
    expect(progress.getAttribute("aria-description")).toBe("읽지 않음 3개");
    const tree = () => navigationRows(required(surface.querySelector(".workspace-tree")));
    const all = tree();
    await act(async () => progress.click());
    const flat = navigationRows(required(surface.querySelector('[data-slot="sidebar-progress"]')));
    await act(async () => required(filters[0]).click());
    expect(tree()).toEqual(all);
    return { all, flat };
  };
  const rail = await snapshot(required(container.querySelector(".workspace-sidebar")));
  expect(rail.all.map(({ level }) => level)).toEqual([
    "workspace",
    "tab",
    "pane",
    "pane",
    "tab",
    "pane",
    "workspace",
    "tab",
    "pane",
    "pane",
    "workspace",
    "empty",
  ]);
  expect(rail.all.some(({ attention }) => attention === "question")).toBe(true);
  expect(rail.all.some(({ command }) => command === "cargo")).toBe(true);
  expect(rail.all.some(({ selected }) => selected === "true")).toBe(true);
  expect(rail.flat.map(({ id }) => id)).toEqual(["p2", "p1", "p5", "p4"]);
  // A progress row leads its caption with why it waits on the user, in words.
  expect(rail.flat.map(({ reason }) => reason)).toEqual([
    text("shell.attention.needsAnswer"),
    text("connection.agentStatus.states.failed"),
    text("connection.agentStatus.states.interrupted"),
    null,
  ]);

  await resizeCompact(true);
  await clickAnywhere(".mobile-brand-trigger");
  const drawer = required(document.querySelector('[data-slot="drawer-content"][data-side="left"]'));
  expect(await snapshot(drawer)).toEqual(rail);
  for (const row of drawer.querySelectorAll(".tree-item, .tree-empty")) {
    expect(row.getAttribute("data-tree-surface")).toBe("drawer");
    const target = row.matches(".tree-empty") ? row : required(row.querySelector(".tree-target"));
    expect(target.classList.contains("h-(--tree-row-height)")).toBe(true);
    if (row.matches(".tree-empty")) continue;
    const menu = required(row.querySelector(".tree-actions button"));
    expect([...menu.classList]).toEqual(
      expect.arrayContaining(["touch-hit", "size-6", "rounded-md"]),
    );
  }

  await clickAnywhere('[data-side="left"] [data-pane-row-id="p5"] .tree-target');
  expect(view().id).toBe("tab-panel-t3");
  expect(selectedMobilePane()).toBe("p5");
  expect(drawerOpen("left")).toBe(false);
  expect(api.mutate).not.toHaveBeenCalled();
});

test("mobile workspace navigation shows Tabs and opens the selected Tab", async () => {
  const control = controlSocket();
  await act(async () =>
    control.receive({
      type: "agentStatuses",
      statuses: [
        { paneId: "p1", state: "running" },
        { paneId: "p2", state: "completed" },
      ],
    }),
  );
  await resizeCompact(true);
  await clickAnywhere(".mobile-brand-trigger");

  const row = required(
    document.querySelector<HTMLElement>('[data-side="left"] .workspace-row[data-sortable-id="w1"]'),
  );
  const workspaceTarget = required(
    row.querySelector<HTMLButtonElement>(".workspace-heading > button"),
  );
  expect(workspaceTarget.classList).toContain("font-semibold");
  // Touch rows carry one menu instead of a close action each, and reserve its room beside
  // their state.
  expect(row.querySelector('.tree-actions [aria-label="Workspace A 메뉴"]')).not.toBeNull();
  expect(row.querySelector('.tree-actions [aria-label$="닫기"]')).toBeNull();
  const tabRow = required(row.querySelector<HTMLElement>('[data-tab-id="t2"] > .tree-item'));
  expect(tabRow.querySelector(".tree-target")?.classList).toContain("font-normal");
  expect(tabRow.querySelector(".tree-target svg")).toBeNull();
  const tabMenu = required(
    tabRow.querySelector<HTMLButtonElement>(':scope > .tree-actions [aria-label="Tab 2 메뉴"]'),
  );
  await act(async () => {
    tabMenu.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    tabMenu.click();
  });
  await settle();
  expect(
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((item) =>
      item.textContent?.trim(),
    ),
  ).toEqual([
    "이름 변경",
    "새 터미널 탭",
    "닫은 항목 다시 열기",
    "위로 이동",
    "아래로 이동",
    "워크스페이스로 이동",
    "완료 알림 끄기",
    "탭 닫기",
  ]);
  await act(async () => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
  await settle();
  expect(row.textContent).toContain("Tab 1");
  expect(row.textContent).toContain("Tab 2");

  await act(async () =>
    required(
      row.querySelector<HTMLButtonElement>('[aria-label="Tab 2 탭 열기, 패널 1개"]'),
    ).click(),
  );
  await settle();
  // The bar names the Pane on screen, here the opened Tab's Agent Pane, and still opens the Pane
  // sheet (without a count pill) so Panes can be added beside it.
  expect(view().id).toBe("tab-panel-t2");
  const trigger = required(container.querySelector(".mobile-pane-trigger"));
  expect(trigger.textContent).toMatch(/^Codex/);
  expect(trigger.textContent).not.toContain("1/1");
  expect(document.querySelector('[data-slot="drawer-content"][data-open]')).toBeNull();
  await clickAnywhere(".mobile-pane-trigger");
  const paneSheet = required(document.querySelector('[data-side="bottom"][data-open]'));
  expect(paneSheet.querySelectorAll("[data-pane-row-id]")).toHaveLength(1);
  expect(paneSheet.textContent).toContain("옆에 새 패널");
  await clickAnywhere('[data-side="bottom"] [data-pane-row-id] .tree-target');
  expect(document.querySelector('[data-slot="drawer-content"][data-open]')).toBeNull();
});

test("compact pane selection retains Agent DOM and sockets without shared mutations", async () => {
  await replacePrimaryPaneLayout(["p1", "p4"]);
  await ready("p4");
  await resizeCompact(true);
  expect(selectedMobilePane()).toBe("p1");
  expect(view().querySelector('[data-pane-id="p1"]')?.getAttribute("data-pane-visible")).toBe(
    "true",
  );
  const timeline = required(
    view().querySelector<HTMLElement>('[data-pane-id="p1"] [data-testid="agent-chat-scroll"]'),
  );
  // Reading-position geometry is covered by the original Web viewport suites and isolated
  // Chromium fixture; JSDOM has no layout. This integration test owns retained DOM/sockets.
  await clickAnywhere(".mobile-pane-trigger");
  await clickAnywhere('[data-side="bottom"] [data-pane-row-id="p4"] .tree-target');
  expect(selectedMobilePane()).toBe("p4");
  const hiddenPane = timeline.closest(".terminal-pane");
  expect(hiddenPane?.hasAttribute("inert")).toBe(true);
  expect(hiddenPane?.getAttribute("data-pane-visible")).toBe("false");
  expect(document.activeElement?.tagName).not.toBe("TEXTAREA");
  await act(async () => socket("p1").receive(snapshot("p1", "epoch", "Hidden pane output"), false));
  await focusPane("p1");
  expect(selectedMobilePane()).toBe("p1");
  expect(view().querySelector('[data-pane-id="p1"] [data-testid="agent-chat-scroll"]')).toBe(
    timeline,
  );
  expect(socket("p1").closed).toBe(false);
  expect(socket("p1").sent.filter((m) => m.type === "attach")).toHaveLength(1);
  expect(api.mutate).not.toHaveBeenCalled();
});

test("compact selection survives Tab/workspace and width round trips, reorder and remote deletion", async () => {
  await replacePrimaryPaneLayout(["p1", "p4", "p5"]);
  await ready("p4");
  await ready("p5");
  await resizeCompact(true);
  await focusPane("p4");
  const pane = view().querySelector('[data-pane-id="p4"]');
  await focusPane("p3");
  await ready("p3");
  await click(".workspace-list button", "Workspace A");
  expect(selectedMobilePane()).toBe("p4");
  await resizeCompact(false);
  expect(view().querySelectorAll('.terminal-pane[aria-hidden="false"]')).toHaveLength(3);
  expect(view().querySelector('[data-pane-id="p4"]')).toBe(pane);
  await resizeCompact(true);
  expect(selectedMobilePane()).toBe("p4");
  await replacePrimaryPaneLayout(["p5", "p4", "p1"], 3);
  expect(selectedMobilePane()).toBe("p4");
  await replacePrimaryPaneLayout(["p5", "p1"], 4);
  expect(selectedMobilePane()).toBe("p3");
  await click(".workspace-list button", "Workspace A");
  expect(selectedMobilePane()).toBe("p1");
  expect(socket("p4").closed).toBe(true);
  await clickAnywhere(".mobile-pane-trigger");
  expect(document.querySelector(".mobile-pane-trigger")?.textContent).toContain("2/2");
  await replacePrimaryPaneLayout(["p1"], 5);
  const singleTrigger = required(document.querySelector(".mobile-pane-trigger"));
  expect(singleTrigger.textContent).not.toContain("1/1");
  expect(
    document.querySelectorAll('[data-side="bottom"][data-open] [data-pane-row-id]'),
  ).toHaveLength(1);
  await clickAnywhere('[data-side="bottom"] [data-pane-row-id="p1"] .tree-target');
  expect(document.querySelector('[data-slot="drawer-content"][data-open]')).toBeNull();
  await swipe(required(container.querySelector(".workspace-page")), [150, 300], [165, 301]);
  expect(drawerOpen("left")).toBe(true);

  expect(api.mutate).not.toHaveBeenCalled();
});

test("compact navigation uses native back to close the top menu before the Pane sheet", async () => {
  await replacePrimaryPaneLayout(["p1", "p4"]);
  await resizeCompact(true);
  await clickAnywhere(".mobile-pane-trigger");
  await clickAnywhere('[data-side="bottom"] [data-pane-row-id="p1"] .tree-actions button');
  await act(async () =>
    window.dispatchEvent(new CustomEvent("stoa-native-back", { cancelable: true })),
  );
  expect(document.querySelector('[data-slot="dropdown-menu-content"][data-open]')).toBeNull();
  expect(document.querySelector('[data-slot="drawer-content"][data-open]')).not.toBeNull();
  await act(async () =>
    window.dispatchEvent(new CustomEvent("stoa-native-back", { cancelable: true })),
  );
  await settle();
  expect(document.querySelector('[data-slot="drawer-content"][data-open]')).toBeNull();
});

test("failed compact creation clears its pending target and uses the selected Pane as source", async () => {
  await replacePrimaryPaneLayout(["p1", "p4"]);
  await ready("p4");
  await resizeCompact(true);
  await focusPane("p4");
  vi.mocked(api.mutate).mockResolvedValueOnce({
    status: "rejected",
    code: "test",
    message: "Creation rejected",
  });
  await clickAnywhere('[aria-label="현재 패널 메뉴"]');
  await clickAnywhere('[data-testid="item-command-new-pane"]');
  await act(async () =>
    required(
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (item) => item.textContent === "터미널",
      ),
    ).click(),
  );
  await settle();
  const command = required(vi.mocked(api.mutate).mock.calls.at(-1))[0].command;
  expect(command.type).toBe("tabSplitPane");
  if (command.type !== "tabSplitPane") throw new Error("Expected split");
  expect(command.paneId).toBe("p4");
  expect(selectedMobilePane()).toBe("p4");
  expect(document.querySelector('[data-slot="mutation-error"]')?.textContent).toContain(
    "Creation rejected",
  );
  await replacePrimaryPaneLayout(["p1", "p4", command.newPaneId], 3);
  expect(selectedMobilePane()).toBe("p4");
});

test("the new-Pane menu opens Git and Agent Panes directly instead of typing a command", async () => {
  await replacePrimaryPaneLayout(["p1", "p4"]);
  await ready("p4");
  await resizeCompact(true);
  await focusPane("p4");
  for (const [id, content] of [
    ["terminal", undefined],
    ["git", { type: "git" }],
    ["agent:claude", { type: "agentDraft", provider: "claude" }],
    ["agent:grok", { type: "agentDraft", provider: "grok" }],
  ] as const) {
    vi.mocked(api.mutate).mockResolvedValueOnce({
      status: "rejected",
      code: "test",
      message: "Creation rejected",
    });
    await clickAnywhere('[aria-label="현재 패널 메뉴"]');
    await clickAnywhere('[data-testid="item-command-new-pane"]');
    const option = `[role="menu"][data-open] [data-testid="item-command-${id}"]`;
    if (!document.querySelector(option))
      await clickAnywhere('[data-testid="item-command-other-agents"]');
    await clickAnywhere(option);
    await settle();
    const command = required(vi.mocked(api.mutate).mock.calls.at(-1))[0].command;
    expect(command).toMatchObject({ type: "tabSplitPane", paneId: "p4" });
    expect("content" in command ? command.content : undefined).toEqual(content);
  }
});

async function pageTouch(target: Element, type: string, x: number, y: number, count = 1) {
  await act(async () => {
    const touch: Touch = {
      identifier: 1,
      clientX: x,
      clientY: y,
      pageX: x,
      pageY: y,
      screenX: x,
      screenY: y,
      radiusX: 1,
      radiusY: 1,
      rotationAngle: 0,
      force: 1,
      target,
    };
    const touches = type === "touchend" || type === "touchcancel" ? [] : Array(count).fill(touch);
    target.dispatchEvent(
      new TouchEvent(type, { bubbles: true, cancelable: true, touches, changedTouches: [touch] }),
    );
  });
}

function drawerOpen(side: "left" | "right") {
  return !!document.querySelector(`[data-slot="drawer-content"][data-side="${side}"][data-open]`);
}

async function swipe(target: Element, from: [number, number], to: [number, number]) {
  await pageTouch(target, "touchstart", ...from);
  await pageTouch(target, "touchmove", ...to);
}

test("a sideways swipe pulls the workspace drawer open rightwards and the 비서 leftwards", async () => {
  await resizeCompact(true);
  const page = required(container.querySelector(".workspace-page"));
  // The browser's first move decides, even a short, slightly curved one.
  await swipe(page, [150, 300], [157, 304]);
  expect(drawerOpen("left")).toBe(true);
  await pageTouch(page, "touchcancel", 157, 304);
  expect(drawerOpen("left")).toBe(false);
  await swipe(page, [250, 300], [242, 305]);
  expect(drawerOpen("right")).toBe(true);
  expect(drawerOpen("left")).toBe(false);
  await pageTouch(page, "touchcancel", 242, 305);
  expect(drawerOpen("right")).toBe(false);
  // 300px is enough to keep the 800px drawer open, even when released from rest.
  let now = 0;
  vi.spyOn(Event.prototype, "timeStamp", "get").mockImplementation(() => now);
  await pageTouch(page, "touchstart", 350, 300);
  now += 100;
  await pageTouch(page, "touchmove", 50, 302);
  now += 150;
  await pageTouch(page, "touchend", 50, 302);
  expect(drawerOpen("right")).toBe(true);
});

test("a short sideways flick opens a drawer even with only one move", async () => {
  await resizeCompact(true);
  const page = required(container.querySelector(".workspace-page"));
  let now = 0;
  vi.spyOn(Event.prototype, "timeStamp", "get").mockImplementation(() => now);
  await pageTouch(page, "touchstart", 150, 300);
  now += 45;
  await pageTouch(page, "touchmove", 196, 302);
  await pageTouch(page, "touchend", 196, 302);
  expect(drawerOpen("left")).toBe(true);
});

test("page swipes leave vertical moves, long presses and multitouch to the page", async () => {
  await resizeCompact(true);
  const page = required(container.querySelector(".workspace-page"));
  for (const [dx, dy] of [
    [4, 30],
    [25, 30],
    [-25, -30],
  ]) {
    await swipe(page, [150, 300], [150 + required(dx), 300 + required(dy)]);
    await pageTouch(page, "touchmove", 330, 350);
    await pageTouch(page, "touchend", 330, 350);
    expect(drawerOpen("left") || drawerOpen("right")).toBe(false);
  }
  // A finger held before it moves is selecting, not swiping.
  let now = 0;
  vi.spyOn(Event.prototype, "timeStamp", "get").mockImplementation(() => now);
  await pageTouch(page, "touchstart", 150, 300);
  now += 500;
  await pageTouch(page, "touchmove", 330, 300);
  await pageTouch(page, "touchend", 330, 300);
  expect(drawerOpen("left")).toBe(false);
  await pageTouch(page, "touchstart", 150, 300, 2);
  await pageTouch(page, "touchmove", 330, 300);
  await pageTouch(page, "touchend", 330, 300);
  expect(drawerOpen("left")).toBe(false);
});

test("a page swipe can begin on a button or link", async () => {
  await resizeCompact(true);
  const page = required(container.querySelector(".workspace-page"));
  const button = required(page.querySelector(".mobile-brand-trigger"));
  const link = document.createElement("a");
  link.href = "#page-swipe";
  page.append(link);
  try {
    for (const target of [button, link]) {
      await swipe(target, [150, 300], [180, 302]);
      expect(drawerOpen("left")).toBe(true);
      await pageTouch(target, "touchcancel", 180, 302);
    }
  } finally {
    link.remove();
  }
});

test("text selection reserves swipes that start on the selected text", async () => {
  await resizeCompact(true);
  const page = required(container.querySelector(".workspace-page"));
  const text = document.createTextNode("Selected conversation text");
  page.append(text);
  const range = document.createRange();
  range.setStart(text, 0);
  range.setEnd(text, text.length);
  // jsdom tracks the selection but does not lay it out.
  Object.defineProperty(range, "getClientRects", {
    value: () => [DOMRect.fromRect({ x: 140, y: 290, width: 60, height: 20 })],
  });
  const selection = required(window.getSelection());
  selection.removeAllRanges();
  selection.addRange(range);
  try {
    expect(selection.isCollapsed).toBe(false);
    await swipe(page, [150, 300], [330, 300]);
    expect(drawerOpen("left")).toBe(false);
    await pageTouch(page, "touchend", 330, 300);

    await swipe(page, [150, 350], [330, 350]);
    expect(drawerOpen("left")).toBe(true);
    await pageTouch(page, "touchcancel", 330, 350);
  } finally {
    selection.removeAllRanges();
    text.remove();
  }
});

test("page swipes leave editors, sideways scrollers and mouse-reading Terminals alone", async () => {
  await resizeCompact(true);
  const page = required(container.querySelector(".workspace-page"));
  const scroller = document.createElement("div");
  scroller.style.overflowX = "auto";
  Object.defineProperties(scroller, { scrollWidth: { value: 600 }, clientWidth: { value: 200 } });
  const editable = document.createElement("div");
  editable.contentEditable = "true";
  editable.setAttribute("contenteditable", "true");
  const mouseTerminal = document.createElement("div");
  mouseTerminal.className = "xterm enable-mouse-events";
  const input = document.createElement("textarea");
  const terminal = document.createElement("div");
  terminal.className = "xterm";
  page.append(scroller, editable, mouseTerminal, input, terminal);
  try {
    for (const target of [scroller, editable, mouseTerminal, input]) {
      await swipe(target, [150, 300], [330, 300]);
      await pageTouch(target, "touchend", 330, 300);
      expect(drawerOpen("left")).toBe(false);
    }
    // A Terminal whose program does not read the mouse swipes like the rest of the page.
    await swipe(terminal, [150, 300], [330, 300]);
    expect(drawerOpen("left")).toBe(true);
    await pageTouch(terminal, "touchcancel", 330, 300);
    await resizeCompact(false);
    await swipe(page, [150, 300], [330, 300]);
    await pageTouch(page, "touchend", 330, 300);
    expect(drawerOpen("left")).toBe(false);
  } finally {
    scroller.remove();
    editable.remove();
    mouseTerminal.remove();
    input.remove();
    terminal.remove();
  }
});
