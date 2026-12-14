// @vitest-environment jsdom
// The Tab strip, and Tabs and Workspaces keeping their surfaces, drafts and sockets across switches.

import { expect, test, vi } from "vitest";
import { api } from "./api";
import { act } from "./test-support/act";
import {
  click,
  container,
  controlSocket,
  findSocket,
  installAppHarness,
  ready,
  required,
  resizeCompact,
  settle,
  snapshot,
  socket,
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

test("the new Tab button starts a Terminal on click and a draft from its context menu", async () => {
  const create = () =>
    required(
      container.querySelector<HTMLButtonElement>('.workspace-header [aria-label="새 터미널 탭"]'),
    );
  vi.mocked(api.mutate).mockResolvedValueOnce({
    status: "rejected",
    code: "test",
    message: "Creation rejected",
  });
  await act(async () => create().click());
  await until(() => vi.mocked(api.mutate).mock.calls.length === 1 && !create().disabled);
  const terminal = required(vi.mocked(api.mutate).mock.calls.at(-1))[0].command;
  expect(terminal).toMatchObject({ type: "tabCreate", workspaceId: "w1", sourcePaneId: "p1" });
  expect(terminal).not.toHaveProperty("content");

  await act(async () => {
    create().dispatchEvent(
      new MouseEvent("contextmenu", { button: 2, bubbles: true, cancelable: true }),
    );
  });
  const agent = () =>
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (choice) => choice.textContent?.trim() === "에이전트 · Codex",
    );
  await settle();
  await until(() => Boolean(agent()));
  await act(async () => required(agent()).click());
  await until(() => vi.mocked(api.mutate).mock.calls.length === 2);
  expect(api.mutate).toHaveBeenLastCalledWith(
    expect.objectContaining({
      command: expect.objectContaining({
        type: "tabCreate",
        workspaceId: "w1",
        sourcePaneId: "p1",
        content: { type: "agentDraft", provider: "codex" },
      }),
    }),
  );
});

test("desktop chrome exposes deep native drag surfaces without marking interactive controls", async () => {
  expect(container.querySelector(".sidebar-brand")?.getAttribute("data-tauri-drag-region")).toBe(
    "deep",
  );
  const header = required(container.querySelector<HTMLElement>(".workspace-header"));
  expect(header.hasAttribute("data-tauri-drag-region")).toBe(false);
  const dragRegions = header.querySelectorAll(".workspace-header-drag-region");
  expect(dragRegions).toHaveLength(1);
  expect(
    Array.from(dragRegions).every(
      (region) =>
        region.getAttribute("data-tauri-drag-region") === "deep" &&
        region.getAttribute("aria-hidden") === "true",
    ),
  ).toBe(true);
  // The region has no content, so it must be sized by position rather than by flex alignment,
  // or it collapses to 0px and window drag and Pane-to-new-Tab drops miss it. It lies behind the
  // tabs so the space around and between them drags too, while the tabs take pointer input back.
  const dragRegion = required(dragRegions[0]);
  expect(dragRegion.classList.contains("absolute")).toBe(true);
  expect(dragRegion.classList.contains("inset-0")).toBe(true);
  expect(header.firstElementChild).toBe(dragRegion);
  const tabStrip = required(header.querySelector<HTMLElement>(".tab-strip"));
  expect(tabStrip.classList.contains("pointer-events-none")).toBe(true);
  expect(
    Array.from(tabStrip.querySelectorAll(".tab-item")).every((item) =>
      item.classList.contains("pointer-events-auto"),
    ),
  ).toBe(true);
  expect(
    required(header.querySelector('[aria-label="새 터미널 탭"]')).classList.contains(
      "pointer-events-auto",
    ),
  ).toBe(true);
  expect(header.querySelector(".workspace-context")).toBeNull();
  expect(header.querySelector(".header-actions")).toBeNull();
  expect(header.querySelector(".tab-strip")?.closest("[data-tauri-drag-region]")).toBeNull();
  expect(
    container.querySelector(".workspace-header button")?.hasAttribute("data-tauri-drag-region"),
  ).toBe(false);

  const tab = required(header.querySelector<HTMLButtonElement>('[role="tab"]'));
  const tablist = required(header.querySelector<HTMLElement>('[role="tablist"]'));
  const ownedTabs = tablist.getAttribute("aria-owns")?.split(" ") ?? [];
  expect(ownedTabs).toEqual(
    Array.from(header.querySelectorAll<HTMLElement>('[role="tab"]'), (item) => item.id),
  );
  expect(tablist.contains(header.querySelector('[aria-label$="탭 닫기"]'))).toBe(false);
  const panel = required(
    container.querySelector<HTMLElement>(`#${tab.getAttribute("aria-controls")}`),
  );
  expect(tab.getAttribute("aria-selected")).toBe("true");
  expect(panel.getAttribute("role")).toBe("tabpanel");
  expect(panel.getAttribute("aria-labelledby")).toBe(tab.id);
  expect(header.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

  await resizeCompact(true);
  expect(
    container.querySelector(".mobile-shell-header")?.getAttribute("data-tauri-drag-region"),
  ).toBe("deep");
  expect(
    container.querySelector(".mobile-shell-header button")?.hasAttribute("data-tauri-drag-region"),
  ).toBe(false);
});

test("desktop tabs remain keyboard-sortable outside the native window drag surface", async () => {
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (
    this: HTMLElement,
  ) {
    const left = this.dataset.sortableId === "t2" ? 120 : 0;
    return {
      x: left,
      y: 0,
      width: 120,
      height: 40,
      top: 0,
      left,
      bottom: 40,
      right: left + 120,
      toJSON() {},
    };
  });
  const tab = required(
    container.querySelector<HTMLButtonElement>('.tab-item[data-sortable-id="t1"] [role="tab"]'),
  );
  await act(async () => tab.focus());

  for (const [index, [key, code]] of [
    [" ", "Space"],
    ["ArrowRight", "ArrowRight"],
    [" ", "Space"],
  ].entries()) {
    const event = new KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true });
    await act(async () => tab.dispatchEvent(event));
    await settle();
    if (index === 0)
      expect(container.querySelector('.tab-item[data-sortable-id="t1"]')?.className).toContain(
        "sortable-dragging",
      );
  }

  expect(api.mutate).toHaveBeenCalledWith(
    expect.objectContaining({
      command: { type: "tabReorder", workspaceId: "w1", tabId: "t1", position: 1 },
    }),
  );
});

test("tab round trips preserve Agent DOM and connection without mounting unvisited tabs", async () => {
  expect(findSocket("p2")).toBeUndefined();
  expect(findSocket("p3")).toBeUndefined();
  const timeline = required(view().querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]'));
  // Reading-position geometry is covered by the original Web viewport suites and isolated
  // Chromium fixture; JSDOM has no layout. This integration test owns retained DOM/sockets.
  await click(".tab-list button", "Tab 2");
  await ready("p2");
  expect(timeline.isConnected).toBe(true);
  expect(timeline.closest(".retained-tab")?.hasAttribute("inert")).toBe(true);
  expect(socket("p1").closed).toBe(false);
  await act(async () => socket("p1").receive(snapshot("p1", "epoch", "Background update"), false));
  await click(".tab-list button", "Tab 1");
  expect(view().querySelector('[data-testid="agent-chat-scroll"]')).toBe(timeline);
  expect(document.activeElement?.tagName).not.toBe("TEXTAREA");

  expect(socket("p1").sent.filter((message) => message.type === "attach")).toHaveLength(1);
  expect(api.bootstrap).toHaveBeenCalledTimes(1);
});

test("workspace round trips restore the last selected tab and its surface", async () => {
  await click(".tab-list button", "Tab 2");
  await ready("p2");
  const previous = view();
  await click(".workspace-list button", "Workspace B");
  await ready("p3");
  await click(".workspace-list button", "Workspace A");
  expect(container.querySelector(".tab-list [aria-current=page]")?.textContent).toContain("Tab 2");
  expect(view()).toBe(previous);
  expect(socket("p2").closed).toBe(false);
});

test("draft text survives tab switches", async () => {
  const composer = required(view().querySelector("textarea"));
  await act(async () => {
    required(Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set).call(
      composer,
      "Unsent draft",
    );
    composer.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(".tab-list button", "Tab 2");
  await ready("p2");
  await click(".tab-list button", "Tab 1");
  expect(view().querySelector("textarea")).toBe(composer);
  expect(composer.value).toBe("Unsent draft");
});

test("closing a visited tab releases its socket and falls back to an existing tab", async () => {
  await click(".tab-list button", "Tab 2");
  await ready("p2");
  const control = controlSocket();
  await act(async () =>
    control.receive({
      type: "changeBatch",
      batch: {
        sequence: 2,
        changes: [
          { operation: "delete", aggregate: { type: "tab", id: "t2" } },
          {
            operation: "replace",
            aggregate: { type: "workspace", id: "w1" },
            revision: 1,
            value: {
              type: "workspace",
              value: { id: "w1", daemonId: "d1", name: "Workspace A", revision: 1, tabIds: ["t1"] },
            },
          },
        ],
      },
    }),
  );
  expect(socket("p2").closed).toBe(true);
  expect(container.querySelector(".tab-list [aria-current=page]")?.textContent).toContain("Tab 1");
});

test("an in-flight Agent request keeps its Tab mounted beyond the recent Tab limit", async () => {
  const originalSocket = socket("p1");
  const input = required(view().querySelector<HTMLTextAreaElement>("textarea"));
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
      input,
      "Retained send",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () =>
    required(
      view().querySelector<HTMLElement>(
        'button[aria-label="메시지 보내기"], button[aria-label="보내고 지시 추가"]',
      ),
    ).click(),
  );
  const operationId = required(
    originalSocket.sent.find(
      (message) =>
        message.type === "providerAction" &&
        (message.action as { method?: string }).method === "send",
    )?.operationId,
  );

  await click(".tab-list button", "Tab 2");
  await ready("p2");
  await click(".workspace-list button", "Workspace B");
  await ready("p3");
  expect(container.querySelector("#tab-panel-t1")).not.toBeNull();
  expect(originalSocket.closed).toBe(false);

  await act(async () =>
    originalSocket.receive({
      type: "commandReceipt",
      paneId: "p1",
      attachmentId: "attachment",
      operationId,
      accepted: false,
      code: "request_rejected",
    }),
  );
  await until(() => container.querySelector("#tab-panel-t1") === null);
});
