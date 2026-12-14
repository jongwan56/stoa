/** Renders the whole App against the mocks in `app-fixture`, one fresh mount per test. */
import { mount } from "@stoa/view";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { providerFixture } from "../agent-test-fixtures";
import { api } from "../api";
import { clearUserStorage } from "../browser-storage";
import { act } from "./act";
// The App loads the Agent surface lazily; loaded here, it renders within the first settle().
import "../components/agent-surface";
import { App } from "../App";
import { COMPACT_LAYOUT_QUERY } from "../compact-layout";
import * as draftKeys from "../e2e/draft-key";
import * as enrollment from "../e2e/enrollment";
import type { LayoutNode } from "../generated/v3-mutation.schema";
import { clearPendingDeepLink, peekPendingDeepLink } from "../native-bridge";
import { COARSE_POINTER_QUERY } from "../touch-input";
import { apiFixture, Socket } from "./app-fixture";

export function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Missing test fixture");
  return value;
}

let compact = false;
let coarsePointer = false;
const mediaListeners = new Set<() => void>();
export async function resizeCompact(value: boolean) {
  await act(async () => {
    compact = value;
    for (const notify of mediaListeners) notify();
  });
  await settle();
}
/** Switches between a touch screen and a mouse-driven one without changing the layout width. */
export async function setCoarsePointer(value: boolean) {
  await act(async () => {
    coarsePointer = value;
    for (const notify of mediaListeners) notify();
  });
  await settle();
}
let unmountApp: () => void = () => {};
/** The element the App renders into; each test gets a new one. */
export let container: HTMLDivElement;
async function mountApp() {
  await act(async () => {
    unmountApp = mount(<App />, container);
  });
}
/** Mounts the App again, as a reload does; `beforeMount` runs while nothing is mounted, as the
 * native shell's callbacks do before the first projection. */
export async function remountApp(beforeMount?: () => void) {
  await act(async () => unmountApp());
  Socket.instances = [];
  beforeMount?.();
  await mountApp();
  await settle();
}
export async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}
export async function until(check: () => boolean) {
  for (let i = 0; i < 150 && !check(); i++) await settle();
  expect(check()).toBe(true);
}
export function findSocket(pane: string) {
  return Socket.instances.find((s) => String(s.url).endsWith(`/ws/agent/${pane}`));
}
export function socket(pane: string) {
  return required(findSocket(pane));
}
/**
 * The App's latest control connection. App tests never welcome it, so a test that outlasts the
 * hello deadline (`CONTROL_DEADLINE_MS`) sees the App replace it; messages must follow.
 */
export function controlSocket() {
  // The socket's URL also names this device's language.
  return required(
    Socket.instances.findLast((s) => new URL(String(s.url)).pathname === "/ws/client"),
  );
}
export function view() {
  return required(container.querySelector<HTMLElement>('.retained-tab[aria-hidden="false"]'));
}
export function dispatchPointer(
  target: EventTarget,
  type: "pointerdown" | "pointermove" | "pointerup",
  init: MouseEventInit,
) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
  Object.defineProperties(event, {
    isPrimary: { value: true },
    pointerId: { value: 1 },
    pointerType: { value: "mouse" },
  });
  target.dispatchEvent(event);
}
export async function click(selector: string, label: string) {
  const button = Array.from(container.querySelectorAll<HTMLButtonElement>(selector)).find((b) =>
    b.textContent?.includes(label),
  );
  expect(button).toBeDefined();
  await act(async () => required(button).click());
  await settle();
}
export function snapshot(pane: string, epoch = "epoch", text = "Recent message", cwd?: string) {
  return {
    type: "snapshot",
    paneId: pane,
    attachmentId: "attachment",
    transferId: crypto.randomUUID(),
    chunkIndex: 0,
    chunkCount: 1,
    snapshot: {
      streamEpoch: epoch,
      providerState: providerFixture(
        [{ id: "recent", turnId: "recent-turn", kind: "userMessage", status: "completed", text }],
        "completed",
        epoch,
        7,
      ),
      runtimeSequence: 7,
      state: "completed",
      ...(cwd
        ? {
            metadata: {
              provider: "codex",
              providerName: "Codex",
              capabilities: {},
              config: {},
              models: [],
              permissionProfiles: [],
              cwd,
            },
          }
        : {}),
      items: [
        { id: "recent", turnId: "recent-turn", kind: "userMessage", status: "completed", text },
      ],
    },
  };
}
export async function ready(pane: string) {
  await until(() => Boolean(findSocket(pane)));
  await act(async () => {
    socket(pane).open();
    socket(pane).receive(snapshot(pane));
  });
  await settle();
}

/**
 * Frames the stubbed `requestAnimationFrame` scheduled for the running test. They are plain timers,
 * which outlive the test environment: one still pending when JSDOM is torn down would run code
 * that reads `window` after it is gone. The test owns them, so they end with it.
 */
const frames = new Set<number>();
/** The running test; a frame runs only while the test that scheduled it does. */
let frameOwner: object | null = null;

function closeFrames() {
  frameOwner = null;
  for (const frame of frames) window.clearTimeout(frame);
  frames.clear();
}

/** Mounts the App with Tab 1's Agent Pane ready before each test and unmounts it after. */
export function installAppHarness() {
  beforeEach(async () => {
    vi.spyOn(enrollment, "resumeKeyInvitation").mockResolvedValue(undefined);
    vi.spyOn(draftKeys, "draftKeys").mockRejectedValue(new draftKeys.PairRequired());
    vi.spyOn(enrollment, "loadDeviceSession").mockImplementation(async () => ({
      status: await api.authStatus(),
      keyLost: false,
    }));
    vi.spyOn(enrollment, "signOutDevice").mockImplementation(async (_device, before, signedOut) => {
      await before();
      signedOut(await api.logout(_device));
      await clearUserStorage();
      return true;
    });
    vi.spyOn(enrollment, "syncHostKeys").mockResolvedValue("ready");
    frameOwner = {};
    vi.clearAllMocks();
    apiFixture.primaryPaneIds = ["p1"];
    window.localStorage.clear();
    window.sessionStorage.clear();
    const pendingLink = peekPendingDeepLink();
    if (pendingLink) clearPendingDeepLink(pendingLink);
    window.history.replaceState(null, "", "/");
    Socket.instances = [];
    compact = false;
    coarsePointer = false;
    mediaListeners.clear();
    vi.stubGlobal("WebSocket", Socket);
    // JSDOM can retain a frame interval created under a previous fake clock.
    // Native Composer schedules frames too; use the current clock for each frame.
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      const owner = frameOwner;
      const frame = window.setTimeout(() => {
        frames.delete(frame);
        if (owner !== null && owner === frameOwner) callback(performance.now());
      }, 16);
      frames.add(frame);
      return frame;
    });
    vi.stubGlobal("cancelAnimationFrame", (frame: number) => {
      frames.delete(frame);
      window.clearTimeout(frame);
    });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches:
        (query === COMPACT_LAYOUT_QUERY && compact) ||
        (query === COARSE_POINTER_QUERY && coarsePointer),
      addEventListener: (_: string, listener: () => void) => {
        if (query === COMPACT_LAYOUT_QUERY || query === COARSE_POINTER_QUERY)
          mediaListeners.add(listener);
      },
      removeEventListener: (_: string, listener: () => void) => mediaListeners.delete(listener),
      // xterm still watches the device pixel ratio through the legacy listener API.
      addListener() {},
      removeListener() {},
    }));
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const top = this.matches("[data-history-row-id]")
        ? -(this.closest<HTMLElement>('[data-testid="agent-chat-scroll"]')?.scrollTop ?? 0)
        : 0;
      return {
        x: 0,
        y: 0,
        width: 800,
        height: 600,
        top,
        left: 0,
        bottom: top + 600,
        right: 800,
        toJSON() {},
      };
    });
    HTMLElement.prototype.scrollIntoView = vi.fn();
    HTMLElement.prototype.getAnimations = vi.fn(() => []);
    container = document.createElement("div");
    document.body.append(container);
    await mountApp();
    await ready("p1");
  });
  afterEach(async () => {
    await act(async () => unmountApp());
    closeFrames();
    container.remove();
    Reflect.deleteProperty(document, "elementFromPoint");
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
}

export async function replacePrimaryPaneLayout(ids: string[], sequence = 2) {
  const layout = ids.slice(1).reduce<LayoutNode>(
    (first, paneId) => ({
      type: "split",
      axis: "horizontal",
      ratio: 5000,
      first,
      second: { type: "leaf", paneId },
    }),
    { type: "leaf", paneId: required(ids[0]) },
  );
  const control = controlSocket();
  await act(async () =>
    control.receive({
      type: "changeBatch",
      batch: {
        sequence,
        changes: [
          {
            operation: "replace",
            aggregate: { type: "tab", id: "t1" },
            revision: sequence,
            value: {
              type: "tab",
              value: {
                id: "t1",
                workspaceId: "w1",
                name: "Tab 1",
                revision: sequence,
                layout,
                panes: Object.fromEntries(
                  ids.map((id) => [id, { id, content: { type: "rootAgent", provider: "codex" } }]),
                ),
              },
            },
          },
        ],
      },
    }),
  );
  await settle();
}
export function selectedMobilePane() {
  return view().querySelector('.terminal-pane[aria-hidden="false"]')?.getAttribute("data-pane-id");
}
export async function focusPane(paneId: string) {
  await act(async () =>
    window.dispatchEvent(new CustomEvent("stoa-focus-pane", { detail: { paneId } })),
  );
  await settle();
}
export async function clickAnywhere(selector: string) {
  await act(async () => required(document.querySelector<HTMLButtonElement>(selector)).click());
  await settle();
}
