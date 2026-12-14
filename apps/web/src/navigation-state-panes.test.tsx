// @vitest-environment jsdom
// Pane headers, focus, splitting, resizing, dragging and closing, and each Pane's Host reachability.

import { expect, test, vi } from "vitest";
import { PANE_TAB_HOVER_DELAY_MS } from "./App";
import { api } from "./api";
import { act } from "./test-support/act";
import { apiFixture } from "./test-support/app-fixture";
import {
  clickAnywhere,
  container,
  controlSocket,
  dispatchPointer,
  findSocket,
  focusPane,
  installAppHarness,
  ready,
  remountApp,
  replacePrimaryPaneLayout,
  required,
  resizeCompact,
  setCoarsePointer,
  settle,
  snapshot,
  socket,
  until,
  view,
} from "./test-support/app-harness";
import { hoverHint } from "./test-support/hint";
import { installHardwareKeyboardState } from "./touch-input";

// vi.mock calls are hoisted above the imports, so they take the shared factories from vi.hoisted.
const fixture = await vi.hoisted(() => import("./test-support/app-fixture"));
vi.mock("./browser-storage", fixture.mockBrowserStorage);
vi.mock("./versions", fixture.mockVersions);
vi.mock("./generated/protocol-validators", fixture.mockProtocolValidators);
vi.mock("./api", fixture.mockApi);
vi.mock("./agent-direct", fixture.mockAgentDirect);

installAppHarness();

test("Agent Pane header and compact title show the current working directory", async () => {
  await until(() => Boolean(findSocket("p1")));
  await act(async () => {
    socket("p1").open();
    socket("p1").receive(snapshot("p1", "epoch", "Recent message", "/Users/test/projects/stoa"));
  });
  await settle();
  const cwd = required(view().querySelector<HTMLElement>(".agent-pane-cwd"));
  expect(cwd.textContent).toBe("…/projects/stoa");
  expect(cwd.hasAttribute("title")).toBe(false);
  expect(await hoverHint(cwd)).toBe("/Users/test/projects/stoa");

  // Session state stays in the left title group beside the Pane title, separate from right-side actions.
  await act(async () =>
    controlSocket().receive({
      type: "agentStatus",
      status: { paneId: "p1", state: "running" },
    }),
  );
  const status = required(
    view().querySelector<HTMLElement>(
      '[data-pane-id="p1"] .pane-drag-handle .agent-runtime-status',
    ),
  );
  expect(Boolean(status.compareDocumentPosition(cwd) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(
    true,
  );

  // Compact screens hide Pane headers, so the app bar's title carries the directory under it.
  await resizeCompact(true);
  const compactCwd = required(
    container.querySelector<HTMLElement>(".mobile-shell-header .mobile-pane-cwd"),
  );
  expect(compactCwd.textContent).toBe("…/projects/stoa");
  const headerStatus = '[data-pane-id="p1"] .pane-drag-handle .agent-runtime-status';
  expect(view().querySelector(headerStatus)).toBeNull();
  await resizeCompact(false);
  expect(view().querySelector(headerStatus)).not.toBeNull();
});

test("Agent Pane title menu copies the harness session ID once the harness has assigned one", async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  await until(() => Boolean(findSocket("p1")));
  const message = snapshot("p1", "epoch", "Recent message", "/Users/test/projects/stoa");
  await act(async () => {
    socket("p1").open();
    socket("p1").receive(message);
  });
  await settle();
  const title = required(
    view().querySelector<HTMLElement>('[data-pane-id="p1"] .pane-drag-handle'),
  );
  async function menuItems() {
    await act(async () =>
      title.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }),
      ),
    );
    const menu = required(
      document.querySelector<HTMLElement>('[data-slot="dropdown-menu-content"][data-open]'),
    );
    return [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  }
  expect((await menuItems()).map((item) => item.textContent)).not.toContain("세션 ID 복사");
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });

  // The harness reports its session with the agent of a later runtime event.
  const agent = {
    ...message.snapshot.providerState.agent,
    persistence: { provider: "codex", sessionId: "thread-1" },
  };
  await act(async () =>
    socket("p1").receive({
      type: "provider",
      paneId: "p1",
      streamEpoch: "epoch",
      runtimeSequence: 8,
      envelope: {
        paneId: "p1",
        epoch: "epoch",
        sequence: 8,
        agent,
        lifecycle: "idle",
        event: { type: "state", lifecycle: "idle" },
      },
    }),
  );
  await settle();
  const copy = (await menuItems()).find((item) => item.textContent === "세션 ID 복사");
  await act(async () => required(copy).click());
  expect(writeText).toHaveBeenCalledWith("thread-1");
});

test("fades every Pane body but the focused one, and only once its Tab is split", async () => {
  expect(view().querySelector('[data-pane-id="p1"]')).not.toBeNull();
  expect(view().querySelector(".pane-unfocused")).toBeNull();

  apiFixture.primaryPaneIds = ["p1", "p4"];
  await remountApp();
  await ready("p4");
  const input = required(view().querySelector<HTMLTextAreaElement>('[data-pane-id="p4"] textarea'));
  await act(async () => input.focus());
  expect(
    Array.from(view().querySelectorAll(".pane-unfocused"), (pane) =>
      pane.getAttribute("data-pane-id"),
    ),
  ).toEqual(["p1"]);
  expect(view().querySelector('[data-pane-id="p4"]')?.classList.contains("pane-unfocused")).toBe(
    false,
  );
});

test("Pane split actions keep normal clicks and expose Git and recent Agent targets from context menus", async () => {
  const horizontal = required(view().querySelector<HTMLButtonElement>('[aria-label="좌우 분할"]'));
  await act(async () => horizontal.click());
  expect(vi.mocked(api.mutate).mock.calls.at(-1)?.[0].command).toMatchObject({
    type: "tabSplitPane",
    paneId: "p1",
    axis: "horizontal",
  });

  vi.mocked(api.mutate).mockClear();
  await act(async () =>
    horizontal.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }),
    ),
  );
  const menu = required(
    document.querySelector<HTMLElement>('[data-slot="dropdown-menu-content"][data-open]'),
  );
  expect(menu.textContent).toContain("터미널");
  expect(menu.textContent).toContain("Git");
  expect(menu.textContent).toContain("에이전트 · Codex");
  const git = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (item) => item.textContent === "Git",
  );
  await act(async () => git?.click());
  expect(vi.mocked(api.mutate).mock.calls.at(-1)?.[0].command).toMatchObject({
    type: "tabSplitPane",
    paneId: "p1",
    axis: "horizontal",
  });

  await resizeCompact(true);
  expect(container.querySelector('[aria-label="패널 분할"]')).toBeNull();
  await clickAnywhere('[aria-label="현재 패널 메뉴"]');
  const compactMenu = required(
    document.querySelector<HTMLElement>('[data-slot="dropdown-menu-content"][data-open]'),
  );
  expect(compactMenu.textContent).toContain("옆에 새 패널");
  expect(compactMenu.textContent).toContain("패널 닫기");
  expect(compactMenu.textContent).not.toContain("좌우 분할");
  await clickAnywhere('[data-testid="item-command-new-pane"]');
  const choices = required(
    document.querySelector('[data-slot="dropdown-menu-sub-content"][data-open]'),
  );
  expect(choices.textContent).toContain("터미널");
  expect(choices.textContent).toContain("Git");
  expect(choices.textContent).toContain("에이전트 · Codex");
  await clickAnywhere('[data-testid="item-command-other-agents"]');
  expect(document.querySelector('[data-testid="item-command-agent:grok"]')).not.toBeNull();
  expect(document.querySelector('[data-testid="item-command-agent:copilot"]')).toBeNull();
});

test("desktop split separators expose their value and persist keyboard resizing", async () => {
  await replacePrimaryPaneLayout(["p1", "p4"]);
  const separator = required(view().querySelector<HTMLButtonElement>('[role="separator"]'));
  expect(separator.getAttribute("aria-orientation")).toBe("vertical");
  expect(separator.getAttribute("aria-valuenow")).toBe("50");
  expect(separator.style.cursor).toBe("col-resize");
  // The handle fills the 8px gap between two Pane sheets.
  expect(separator.className).toContain("w-2");
  expect(separator.className).not.toContain("w-6");

  await act(async () => {
    separator.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  });
  expect(separator.getAttribute("aria-valuenow")).toBe("53");
  await act(async () => {
    separator.dispatchEvent(new KeyboardEvent("keyup", { key: "ArrowRight", bubbles: true }));
  });
  await settle();

  expect(api.mutate).toHaveBeenCalledWith(
    expect.objectContaining({
      command: expect.objectContaining({
        type: "tabResizeSplit",
        tabId: "t1",
        layout: expect.objectContaining({ ratio: 5250 }),
      }),
    }),
  );
});

test("pane dragging keeps the source surface and cursor treatment neutral", async () => {
  await replacePrimaryPaneLayout(["p1", "p4"]);
  const handle = required(view().querySelector<HTMLButtonElement>(".pane-drag-handle"));
  const pane = required(handle.closest<HTMLElement>(".terminal-pane"));
  const canvas = required(pane.parentElement);

  await act(async () => {
    handle.focus();
    handle.dispatchEvent(
      new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true, cancelable: true }),
    );
  });
  await settle();

  expect(canvas.dataset.paneDragging).toBe("true");
  expect(canvas.className).toContain("data-[pane-dragging]:[&_*]:cursor-default");
  expect(pane.className).toContain("pane-dragging");
  expect(pane.className).not.toContain("opacity-[0.42]");
  expect(handle.className).toContain("active:bg-transparent");
});

test("dragging a Pane over another tab activates it after the hover delay and moves the Pane", async () => {
  vi.useFakeTimers();
  let hit: Element | null = null;
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    value: vi.fn(() => hit),
  });
  const sourceHandle = required(view().querySelector<HTMLButtonElement>(".pane-drag-handle"));
  const targetTab = required(container.querySelector<HTMLElement>('[data-pane-tab-id="t2"]'));

  await act(async () => {
    dispatchPointer(sourceHandle, "pointerdown", {
      button: 0,
      buttons: 1,
      clientX: 10,
      clientY: 80,
    });
    hit = targetTab;
    dispatchPointer(document, "pointermove", { buttons: 1, clientX: 30, clientY: 80 });
    dispatchPointer(document, "pointermove", { buttons: 1, clientX: 31, clientY: 80 });
  });
  // The hovered Tab's capsule takes the drop-target fill and ring (styles.css).
  expect(targetTab.closest(".tab-item")?.classList).toContain("pane-drop-hover");

  await act(async () => {
    await vi.advanceTimersByTimeAsync(PANE_TAB_HOVER_DELAY_MS - 1);
  });
  expect(container.querySelector('[data-pane-tab-id="t1"]')?.getAttribute("aria-selected")).toBe(
    "true",
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(container.querySelector('[data-pane-tab-id="t2"]')?.getAttribute("aria-selected")).toBe(
    "true",
  );
  expect(container.querySelector(".pane-drag-preview")?.className).toContain("visible");

  const targetPane = required(view().querySelector<HTMLElement>('[data-pane-id="p2"]'));
  await act(async () => {
    hit = targetPane;
    dispatchPointer(document, "pointermove", { buttons: 1, clientX: 100, clientY: 220 });
    dispatchPointer(document, "pointerup", { button: 0, clientX: 100, clientY: 220 });
  });
  vi.useRealTimers();
  await settle();

  expect(api.mutate).toHaveBeenCalledWith(
    expect.objectContaining({
      command: expect.objectContaining({
        type: "tabMovePane",
        workspaceId: "w1",
        sourceTabId: "t1",
        targetTabId: "t2",
        paneId: "p1",
        targetPaneId: "p2",
      }),
    }),
  );
});

test("dropping a Pane on the empty header region creates a new tab from that Pane", async () => {
  let hit: Element | null = null;
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    value: vi.fn(() => hit),
  });
  const sourceHandle = required(view().querySelector<HTMLButtonElement>(".pane-drag-handle"));
  const newTabTarget = required(
    container.querySelector<HTMLElement>("[data-pane-new-tab-drop-zone]"),
  );

  await act(async () => {
    dispatchPointer(sourceHandle, "pointerdown", {
      button: 0,
      buttons: 1,
      clientX: 10,
      clientY: 80,
    });
    hit = newTabTarget;
    dispatchPointer(document, "pointermove", { buttons: 1, clientX: 40, clientY: 80 });
    dispatchPointer(document, "pointermove", { buttons: 1, clientX: 41, clientY: 80 });
  });
  expect(newTabTarget.dataset.paneDropTarget).toBe("true");

  await act(async () => {
    dispatchPointer(document, "pointerup", { button: 0, clientX: 40, clientY: 80 });
  });
  await settle();

  expect(api.mutate).toHaveBeenCalledWith(
    expect.objectContaining({
      command: expect.objectContaining({
        type: "tabMovePaneToNewTab",
        workspaceId: "w1",
        sourceTabId: "t1",
        paneId: "p1",
        name: "Tab 1",
      }),
    }),
  );
});

test("healthy Agent transport stays interactive through a control outage but respects sleep", async () => {
  const timeline = view().querySelector('[data-testid="agent-chat-scroll"]');
  const control = controlSocket();
  await act(async () =>
    control.receive({ type: "daemonStatus", daemonId: "d1", status: "offline" }),
  );
  expect(view().querySelector('[data-testid="agent-chat-scroll"]')).toBe(timeline);
  expect(view().querySelector(".pane-content")?.hasAttribute("inert")).toBe(false);
  await act(async () =>
    control.receive({ type: "daemonStatus", daemonId: "d1", status: "offline", sleeping: true }),
  );
  expect(view().querySelector(".pane-content")?.hasAttribute("inert")).toBe(true);
  const sleepingState = required(
    view().querySelector<HTMLElement>('[data-pane-connection-state="sleeping"]'),
  );
  expect(sleepingState.getAttribute("role")).toBe("status");
  expect(sleepingState.getAttribute("aria-live")).toBe("polite");
  expect(sleepingState.querySelector("h2")?.textContent).toBe("Host가 절전 중입니다");
  expect(sleepingState.querySelector("p")?.textContent).toBe(
    "Host를 깨우면 자동으로 다시 연결됩니다.",
  );
  await act(async () =>
    control.receive({ type: "daemonStatus", daemonId: "d1", status: "online" }),
  );
  expect(view().querySelector("[data-pane-connection-state]")).toBeNull();
  expect(view().querySelector('[data-testid="agent-chat-scroll"]')).toBe(timeline);
  expect(socket("p1").closed).toBe(false);
});

test("a lost Agent transport shows the offline Host immediately and keeps the conversation", async () => {
  const control = controlSocket();
  const timeline = required(view().querySelector('[data-testid="agent-chat-scroll"]'));
  await act(async () => {
    control.receive({ type: "daemonStatus", daemonId: "d1", status: "offline" });
    socket("p1").close();
  });
  expect(view().querySelector(".pane-content")?.hasAttribute("inert")).toBe(true);
  expect(view().querySelector('[data-pane-connection-state="offline"]')).not.toBeNull();
  expect(view().querySelector('[data-testid="agent-chat-scroll"]')).toBe(timeline);
});

test.each([false, true])(
  "Agent links open externally and Pane controls omit the browser (compact=%s)",
  async (isCompact) => {
    await resizeCompact(isCompact);
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    try {
      const response = snapshot("p1", "epoch", "[Open site](https://example.com/docs)");
      required(response.snapshot.items[0]).kind = "finalAnswer";
      await act(async () => socket("p1").receive(response));
      vi.mocked(api.mutate).mockClear();
      // The original markdown renderer parses asynchronously before it draws links.
      await vi.waitFor(() =>
        required(document.querySelector('a[href="https://example.com/docs"]')),
      );
      await clickAnywhere('a[href="https://example.com/docs"]');
      expect(open).toHaveBeenCalledWith(
        "https://example.com/docs",
        "_blank",
        "noopener,noreferrer",
      );
      expect(api.mutate).not.toHaveBeenCalled();
      expect(view().querySelector('[aria-label="브라우저 열기"]')).toBeNull();
      if (isCompact) {
        await clickAnywhere('[aria-label="현재 패널 메뉴"]');
        expect(
          Array.from(document.querySelectorAll('[role="menuitem"]')).some((item) =>
            item.textContent?.includes("브라우저"),
          ),
        ).toBe(false);
      }
      expect(socket("p1").closed).toBe(false);
    } finally {
      open.mockRestore();
    }
  },
);

test("close is busy until its successful result is recovered without a control batch", async () => {
  await replacePrimaryPaneLayout(["p1", "p4"]);
  const next = await api.bootstrap();
  next.sequence = 3;
  const tab = required(next.tabs.find((tab) => tab.id === "t1"));
  tab.revision = 3;
  tab.layout = { type: "leaf", paneId: "p4" };
  tab.panes = { p4: { id: "p4", content: { type: "rootAgent", provider: "codex" } } };
  vi.mocked(api.bootstrap).mockResolvedValueOnce(next);
  vi.mocked(api.mutate).mockResolvedValueOnce({ status: "applied", sequence: 3, revisions: [] });
  const button = required(
    view().querySelector<HTMLButtonElement>('[data-pane-id="p1"] [aria-label="패널 닫기"]'),
  );
  await act(async () => button.click());
  expect(button.disabled).toBe(true);
  expect(button.getAttribute("aria-busy")).toBe("true");
  await act(async () => button.click());
  expect(api.mutate).toHaveBeenCalledTimes(1);
  await until(() => !view().querySelector('[data-pane-id="p1"]'));
  expect(view().querySelector('[data-pane-id="p4"]')).not.toBeNull();
});

test("a touch screen focuses a chosen Pane's input only while a hardware keyboard types", async () => {
  apiFixture.primaryPaneIds = ["p1", "p4"];
  await remountApp();
  await ready("p1");
  await ready("p4");
  const inside = (pane: string) =>
    Boolean(document.activeElement?.closest(`[data-pane-id="${pane}"]`));
  await focusPane("p4");
  await until(() => inside("p4"));
  const uninstall = installHardwareKeyboardState();
  try {
    await setCoarsePointer(true);
    // A tap chooses the Pane but leaves its input alone, so no on-screen keyboard opens.
    document.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }),
    );
    await focusPane("p1");
    for (let frame = 0; frame < 10; frame++) await settle();
    expect(inside("p1")).toBe(false);
    // A key from a hardware keyboard brings back keyboard focus as on the desktop.
    document.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyA", key: "a", bubbles: true }));
    await focusPane("p1");
    await until(() => inside("p1"));
  } finally {
    uninstall();
  }
});

test("desktop headers keep search, horizontal split, menu and close while coarse-pointer folds inline actions into a single menu", async () => {
  await replacePrimaryPaneLayout(["p1", "p4"]);
  const pane = () => required(view().querySelector<HTMLElement>('[data-pane-id="p1"]'));
  expect(pane().querySelector('[aria-label="좌우 분할"]')).not.toBeNull();
  expect(pane().querySelector('[aria-label="상하 분할"]')).toBeNull();
  expect(pane().querySelector('[aria-label="완료 알림 끄기"]')).toBeNull();
  expect(pane().querySelector(".pane-menu-action")).not.toBeNull();
  expect(pane().querySelector('[aria-label="패널 닫기"]')).not.toBeNull();

  await setCoarsePointer(true);
  expect(pane().querySelector('[aria-label="좌우 분할"]')).toBeNull();
  expect(pane().querySelector('[aria-label="상하 분할"]')).toBeNull();
  expect(pane().querySelector('[aria-label="패널 닫기"]')).toBeNull();
  expect(pane().querySelector('[aria-label="완료 알림 끄기"]')).toBeNull();

  // Muted completion notifications stay toggleable directly from the header.
  await act(async () =>
    controlSocket().receive({
      type: "agentStatus",
      status: { paneId: "p1", state: "idle", notifications: "questions" },
    }),
  );
  expect(pane().querySelector('[aria-label="완료 알림 켜기"]')).not.toBeNull();

  // The single Pane menu exposes search, desktop splits, new Pane, notifications and close.
  const menuButton = required(pane().querySelector<HTMLButtonElement>(".pane-menu-action"));
  await act(async () => menuButton.click());
  const menu = required(
    document.querySelector<HTMLElement>('[data-testid="item-menu-pane-header-menu"][data-open]'),
  );
  expect(menu.textContent).toContain("대화 검색");
  expect(menu.textContent).toContain("좌우 분할");
  expect(menu.textContent).toContain("상하 분할");
  expect(menu.textContent).toContain("옆에 새 패널");
  expect(menu.textContent).toContain("완료 알림 켜기");
  expect(menu.textContent).toContain("패널 닫기");

  vi.mocked(api.mutate).mockClear();
  const split = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) =>
    item.textContent?.includes("좌우 분할"),
  );
  await act(async () => required(split).click());
  expect(vi.mocked(api.mutate).mock.calls.at(-1)?.[0].command).toMatchObject({
    type: "tabSplitPane",
    paneId: "p1",
    axis: "horizontal",
  });
});
