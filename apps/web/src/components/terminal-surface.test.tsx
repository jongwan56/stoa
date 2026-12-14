// @vitest-environment jsdom
import { mount, signal } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { SurfaceActivity } from "@/ui/surface";
import { createPaneCommandQueue, PaneCommandQueue } from "../agent-pane-commands";
import { hostBecameReady } from "../host-operations";
import {
  decodeTerminalFrame,
  encodeTerminalFrame,
  TERMINAL_NIL_ID,
  TerminalFrameKind,
} from "../terminal-protocol";
import { TerminalSurface } from "./terminal-surface";

const state = await vi.hoisted(async () => {
  const { signal } = await import("@stoa/view");
  return {
    osc: null as ((data: string) => boolean) | null,
    created: 0,
    compact: signal(false),
    coarsePointer: signal(false),
    dispose: vi.fn(),
    fit: vi.fn(),
    scroll: vi.fn(),
    terminalResize: vi.fn(),
    options: null as Record<string, unknown> | null,
    data: null as ((data: string) => void) | null,
    resize: null as (() => void) | null,
    buffer: { viewportY: 80, baseY: 400 },
    openNativeTerminal: vi.fn(async () => null),
    selection: "selected output",
    paste: vi.fn(),
    keyHandler: null as ((event: KeyboardEvent) => boolean) | null,
    /** The admission refusal the next received frame opens as, if any. */
    admission: null as string | null,
    /** A Host key read the test settles, if any. */
    keyLoad: null as Promise<void> | null,
  };
});
// Keep UI fixtures synchronous. The real wire codec, including header authentication and
// retry salts, is exercised in src/e2e/terminal-stream.test.ts.
vi.mock("../e2e/enrollment", () => ({
  invalidateRelayHostKey: vi.fn(),
  loadRelayHostKey: async (daemonId: string) => {
    const pending = state.keyLoad;
    state.keyLoad = null;
    if (pending) await pending;
    return { daemonId, generation: 1, root: {} };
  },
}));
vi.mock("../e2e/values", () => ({
  openValue: vi.fn(),
  sealValue: async () => "e1.1.rpc.openTerminalWebRtc.opaque",
}));
vi.mock("../e2e/terminal-stream", async (original) => {
  const actual = await original<typeof import("../e2e/terminal-stream")>();
  return {
    ...actual,
    terminalStream: () => ({
      attach: encodeTerminalFrame,
      open: async (frame: ArrayBuffer) => {
        const refusal = state.admission;
        state.admission = null;
        if (refusal) throw new actual.TerminalAdmissionFailure(refusal as never);
        return decodeTerminalFrame(frame);
      },
      send: async (
        frame: Parameters<typeof encodeTerminalFrame>[0],
        write: (bytes: ArrayBuffer) => void,
      ) => {
        write(encodeTerminalFrame(frame));
      },
      reset() {},
    }),
  };
});
vi.mock("../compact-layout", () => ({ compactLayout: () => state.compact() }));
vi.mock("../touch-input", () => ({ coarsePointer: () => state.coarsePointer() }));
vi.mock("../native-bridge", () => ({
  openNativeTerminal: state.openNativeTerminal,
  openExternalUrl: vi.fn(),
  terminalKeyHaptic: vi.fn(),
}));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    parser = {
      registerOscHandler: (_id: number, handler: (data: string) => boolean) => {
        state.osc = handler;
        return { dispose() {} };
      },
    };
    rows = 24;
    cols = 80;
    unicode = { activeVersion: "" };
    options: Record<string, unknown>;
    buffer = { active: state.buffer };
    modes = { applicationCursorKeysMode: true };
    textarea = document.createElement("textarea");
    constructor(options: Record<string, unknown>) {
      state.created++;
      state.options = options;
      this.options = options;
    }
    loadAddon() {}
    getSelection() {
      return state.selection;
    }
    hasSelection() {
      return Boolean(state.selection);
    }
    paste = state.paste;
    attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean) {
      state.keyHandler = handler;
    }
    open(element: HTMLElement) {
      element.append(this.textarea);
      this.textarea.addEventListener("paste", (event) => {
        const text = (event as ClipboardEvent).clipboardData?.getData("text/plain");
        if (text) state.data?.(text);
      });
    }
    focus() {
      this.textarea.focus();
    }
    input(data: string) {
      state.data?.(data);
    }
    reset() {}
    resize(cols: number, rows: number) {
      this.cols = cols;
      this.rows = rows;
      state.terminalResize(cols, rows);
    }
    write(data: Uint8Array | string, callback?: () => void) {
      const text = typeof data === "string" ? data : new TextDecoder().decode(data);
      for (const part of text.split("\x1b]52;").slice(1)) state.osc?.(part.split("\x07")[0] ?? "");
      callback?.();
    }
    onData(callback: (data: string) => void) {
      state.data = callback;
      return { dispose() {} };
    }
    scrollToLine(line: number) {
      state.scroll(line);
      state.buffer.viewportY = line;
    }
    dispose = state.dispose;
  },
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit = state.fit;
  },
}));
vi.mock("@xterm/addon-unicode11", () => ({ Unicode11Addon: class {} }));
vi.mock("@xterm/addon-search", () => ({
  SearchAddon: class {
    findNext() {}
    findPrevious() {}
  },
}));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: class {} }));
class Socket extends EventTarget {
  static OPEN = 1;
  static all: Socket[] = [];
  readyState = 0;
  attachmentId: string | undefined;
  send = vi.fn((data: ArrayBuffer | string) => {
    if (typeof data === "string") return;
    const frame = decodeTerminalFrame(data);
    if (frame.kind === TerminalFrameKind.attach) this.attachmentId = frame.attachmentId;
  });
  close = vi.fn(() => {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  });
  constructor() {
    super();
    Socket.all.push(this);
  }
  open() {
    this.readyState = Socket.OPEN;
    this.dispatchEvent(new Event("open"));
  }
}
function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Missing test fixture");
  return value;
}

let container: HTMLDivElement;
let unmount: (() => void) | undefined;
const active = signal(true);
const focused = signal(true);
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
/** Runs `fn`, then lets the microtasks and promises it started settle. */
async function act(fn: () => unknown) {
  await fn();
  await tick();
}
const paneId = "00000000-0000-7000-8000-000000000001";
const generationId = "00000000-0000-7000-8000-000000000002";

function snapshot(rows: number, cols: number) {
  const bytes = new Uint8Array(20);
  bytes.set(new TextEncoder().encode("TSNP"));
  bytes[4] = 1;
  const view = new DataView(bytes.buffer);
  view.setUint16(8, rows, false);
  view.setUint16(10, cols, false);
  return bytes;
}

function receive(socket: Socket, frame: Parameters<typeof encodeTerminalFrame>[0]) {
  socket.dispatchEvent(
    new MessageEvent("message", {
      data: encodeTerminalFrame({
        ...frame,
        attachmentId: frame.attachmentId ?? required(socket.attachmentId),
      }),
    }),
  );
}

async function attach(socket: Socket) {
  await act(async () => {
    receive(socket, {
      kind: TerminalFrameKind.attached,
      paneId,
      generationId,
      sequence: 0,
    });
  });
  socket.send.mockClear();
}

async function render(isActive: boolean, openRelay = true) {
  await act(async () => {
    active.set(isActive);
    unmount ??= mount(
      <PaneCommandQueue.Provider value={paneCommands}>
        <SurfaceActivity.Provider value={active}>
          <TerminalSurface paneId={paneId} daemonId="host" focused={focused} />
        </SurfaceActivity.Provider>
      </PaneCommandQueue.Provider>,
      container,
    );
  });
  const socket = Socket.all.at(-1);
  if (openRelay && socket?.readyState === 0) {
    await act(async () => socket.open());
    socket.send.mockClear();
  }
}
const paneCommands = createPaneCommandQueue(() => true);
beforeEach(() => {
  paneCommands.clear();
  vi.clearAllMocks();
  state.created = 0;
  state.compact.set(false);
  state.coarsePointer.set(false);
  focused.set(true);
  state.options = null;
  Socket.all = [];
  state.buffer.viewportY = 80;
  state.buffer.baseY = 400;
  state.openNativeTerminal.mockResolvedValue(null);
  state.paste.mockClear();
  state.keyHandler = null;
  state.admission = null;
  state.keyLoad = null;
  document.documentElement.dataset.client = "web";
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn(async () => undefined), readText: vi.fn(async () => "pasted text") },
  });
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal(
    "RTCPeerConnection",
    class {
      iceGatheringState = "complete";
      localDescription: object | null = null;
      createDataChannel() {
        return Object.assign(new EventTarget(), {
          binaryType: "arraybuffer",
          readyState: "connecting",
          send: vi.fn(),
          close: vi.fn(),
        });
      }
      async createOffer() {
        return {};
      }
      async setLocalDescription(description: object) {
        this.localDescription = description;
      }
      async setRemoteDescription() {}
      close() {}
    },
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        state.resize = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: {
      ready: Promise.resolve(),
      load: () => Promise.resolve([]),
      addEventListener() {},
      removeEventListener() {},
    },
  });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  container = document.createElement("div");
  document.body.append(container);
});

test.each([
  { kind: TerminalFrameKind.exit, reason: "터미널 프로세스가 종료되었습니다" },
  { kind: TerminalFrameKind.error, reason: "이 터미널의 화면을 더는 복구할 수 없습니다." },
])(
  "a terminal that ends with frame $kind offers the same fresh attach",
  async ({ kind, reason }) => {
    await render(true);
    const socket = required(Socket.all[0]);
    await attach(socket);
    await act(() =>
      receive(socket, {
        kind,
        paneId,
        generationId,
        payload:
          kind === TerminalFrameKind.error
            ? new TextEncoder().encode("snapshotUnavailable")
            : undefined,
      }),
    );
    const card = required(container.querySelector(".terminal-state"));
    expect(card.textContent).toContain(reason);
    const button = required(card.querySelector("button"));
    expect(button.textContent?.trim()).toBe("새 터미널 시작");
    await act(() => button.click());
    const next = required(Socket.all[1]);
    await act(() => next.open());
    const offer = required(next.send.mock.calls[0]?.[0]);
    if (typeof offer === "string") throw new Error("Expected binary Terminal attach");
    expect(decodeTerminalFrame(offer)).toMatchObject({
      kind: TerminalFrameKind.attach,
      paneId,
      generationId: TERMINAL_NIL_ID,
      sequence: 0,
    });
  },
);

test("a key rotation waits until the Host's keys are ready again, and a stale generation reattaches at once", async () => {
  await render(true);
  const first = required(Socket.all[0]);
  await attach(first);
  state.admission = "key_rotating";
  await act(() => receive(first, { kind: TerminalFrameKind.output, paneId, generationId }));
  // Longer than the retry this replaced.
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  expect(Socket.all).toHaveLength(1);
  await act(() => hostBecameReady("another-host"));
  expect(Socket.all).toHaveLength(1);
  await act(() => hostBecameReady("host"));
  const second = await vi.waitFor(() => required(Socket.all[1]));
  await act(() => second.open());
  await attach(second);
  state.admission = "key_generation_stale";
  await act(() => receive(second, { kind: TerminalFrameKind.output, paneId, generationId }));
  const third = await vi.waitFor(() => required(Socket.all[2]));
  await act(() => third.open());
  await attach(third);
  // The keys can be ready again before the refusal that waited for them arrives.
  await act(() => hostBecameReady("host"));
  state.admission = "key_rotating";
  await act(() => receive(third, { kind: TerminalFrameKind.output, paneId, generationId }));
  await vi.waitFor(() => required(Socket.all[3]));
});

test("a key read that fails after the Host became ready again reads once more", async () => {
  let fail: (error: Error) => void = () => {};
  state.keyLoad = new Promise((_, reject) => {
    fail = reject;
  });
  await render(true, false);
  expect(Socket.all).toHaveLength(0);
  await act(() => hostBecameReady("host"));
  await act(async () => fail(new Error("Host 키를 읽지 못했습니다.")));
  await vi.waitFor(() => required(Socket.all[0]));
});

test("a key read that failed with nothing about the keys changing reads again when the network returns", async () => {
  let fail: (error: Error) => void = () => {};
  state.keyLoad = new Promise((_, reject) => {
    fail = reject;
  });
  await render(true, false);
  await act(async () => fail(new Error("Server에 연결할 수 없습니다.")));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(Socket.all).toHaveLength(0);
  await act(() => window.dispatchEvent(new Event("online")));
  await vi.waitFor(() => required(Socket.all[0]));
});

test("a return during a key read that then fails reads again", async () => {
  let fail: (error: Error) => void = () => {};
  state.keyLoad = new Promise((_, reject) => {
    fail = reject;
  });
  await render(true, false);
  await act(() => window.dispatchEvent(new Event("focus")));
  await act(async () => fail(new Error("Server에 연결할 수 없습니다.")));
  await vi.waitFor(() => required(Socket.all[0]));
});

test("mobile uses explicit clipboard controls without installing a long-press context menu", async () => {
  document.documentElement.dataset.client = "android";
  state.compact.set(true);
  await render(true);
  expect(container.querySelector("[data-app-context-menu]")).toBeNull();
  expect(container.querySelector<HTMLButtonElement>('button[aria-label="복사"]')).not.toBeNull();
  expect(
    container.querySelector<HTMLButtonElement>('button[aria-label="붙여넣기"]'),
  ).not.toBeNull();
});

test("the Pane's search command opens the output search, and only the focused split Pane keeps the touch rows", async () => {
  state.coarsePointer.set(true);
  await render(true);
  await attach(required(Socket.all[0]));
  expect(container.querySelector('input[aria-label="터미널 출력 검색"]')).toBeNull();
  await act(async () => {
    paneCommands.request(paneId, "search");
    await new Promise((resolve) => requestAnimationFrame(resolve));
  });
  expect(container.querySelector('input[aria-label="터미널 출력 검색"]')).not.toBeNull();
  // Search lives in the Pane chrome, so the touch rows carry only the keyboard.
  expect(container.querySelector('button[aria-label="검색"]')).toBeNull();
  expect(container.querySelector(".terminal-accessories .terminal-keyboard")).not.toBeNull();

  await act(async () =>
    required(
      container.querySelector<HTMLButtonElement>(".terminal-keyboard-trigger button"),
    ).click(),
  );
  expect(container.querySelector('[aria-label="터미널 가상 키보드"]')).not.toBeNull();
  await act(async () => focused.set(false));
  // Another Pane took focus: its keyboard goes down instead of waiting folded away.
  expect(container.querySelector('[aria-label="터미널 가상 키보드"]')).toBeNull();
});

test("terminal copy shortcut uses the clipboard and paste stays on xterm's native path", async () => {
  await render(true);
  const socket = required(Socket.all[0]);
  await attach(socket);
  expect(state.keyHandler).not.toBeNull();
  expect(state.keyHandler?.(new KeyboardEvent("keydown", { key: "c", metaKey: true }))).toBe(false);
  expect(navigator.clipboard.writeText).toHaveBeenCalledWith("selected output");
  expect(state.keyHandler?.(new KeyboardEvent("keydown", { key: "v", metaKey: true }))).toBe(true);
  const paste = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(paste, "clipboardData", {
    value: { getData: () => "pasted text" },
  });
  required(container.querySelector("textarea")).dispatchEvent(paste);
  await act(async () => Promise.resolve());
  expect(navigator.clipboard.readText).not.toHaveBeenCalled();
  expect(state.paste).not.toHaveBeenCalled();
  const inputs = socket.send.mock.calls
    .map(([frame]) => decodeTerminalFrame(frame as ArrayBuffer))
    .filter((frame) => frame.kind === TerminalFrameKind.input);
  expect(inputs.map((frame) => new TextDecoder().decode(frame.payload))).toEqual(["pasted text"]);
});

test("a paste larger than one frame reaches the route as ordered operations of whole characters", async () => {
  await render(true);
  const socket = required(Socket.all[0]);
  await attach(socket);
  const text = `${"echo 붙여넣기 ".repeat(12_000)}🙂\r`;
  required(state.data)(text);
  const frames = socket.send.mock.calls.map(([bytes]) => {
    expect((bytes as ArrayBuffer).byteLength).toBeLessThanOrEqual(64 * 1024);
    return decodeTerminalFrame(bytes as ArrayBuffer);
  });
  expect(frames.length).toBeGreaterThan(2);
  expect(frames.every((frame) => frame.kind === TerminalFrameKind.input)).toBe(true);
  expect(new Set(frames.map((frame) => frame.operationId)).size).toBe(frames.length);
  const sequences = frames.map((frame) => frame.sequence);
  expect(sequences).toEqual([...sequences].sort((a, b) => a - b));
  expect(new Set(sequences).size).toBe(frames.length);
  const strict = new TextDecoder("utf-8", { fatal: true });
  expect(frames.map((frame) => strict.decode(frame.payload)).join("")).toBe(text);
});

test("a touch screen wide enough for the desktop layout keeps the Terminal keyboard", async () => {
  await render(true);
  const trigger = () =>
    Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "터미널 키보드",
    );
  expect(trigger()).toBeUndefined();
  state.coarsePointer.set(true);
  await render(true);
  const socket = required(Socket.all[0]);
  await attach(socket);
  const textarea = required(container.querySelector("textarea"));
  await act(async () => required(trigger()).click());
  expect(textarea.readOnly).toBe(true);
  await act(async () =>
    required(container.querySelector<HTMLButtonElement>('[aria-label="Escape"]')).click(),
  );
  const inputs = socket.send.mock.calls
    .map(([frame]) => decodeTerminalFrame(frame as ArrayBuffer))
    .filter((frame) => frame.kind === TerminalFrameKind.input);
  expect(inputs.map((frame) => new TextDecoder().decode(frame.payload))).toEqual(["\x1b"]);
});

test("mobile virtual keys use the existing input route and restore native input on close and tab switch", async () => {
  state.compact.set(true);
  await render(true);
  const socket = required(Socket.all[0]);
  await attach(socket);
  const click = async (label: string) => {
    const button = Array.from(container.querySelectorAll("button")).find(
      (element) =>
        element.getAttribute("aria-label") === label || element.textContent?.trim() === label,
    );
    await act(async () => required(button).click());
  };
  const textarea = required(container.querySelector("textarea"));
  await click("터미널 키보드");
  expect(textarea.readOnly).toBe(true);
  await click("Ctrl");
  await click("c");
  await click("ArrowUp");
  const inputs = socket.send.mock.calls
    .map(([frame]) => decodeTerminalFrame(frame as ArrayBuffer))
    .filter((frame) => frame.kind === TerminalFrameKind.input);
  expect(inputs.map((frame) => new TextDecoder().decode(frame.payload))).toEqual([
    "\x03",
    "\x1bOA",
  ]);
  await click("기본 키보드로 전환");
  expect(textarea.readOnly).toBe(false);
  expect(document.activeElement).toBe(textarea);
  await click("터미널 키보드");
  await click("Ctrl");
  await render(false);
  expect(textarea.readOnly).toBe(false);
  await render(true);
  expect(container.querySelector('[aria-label="터미널 가상 키보드"]')).toBeNull();
  await click("터미널 키보드");
  expect(container.querySelector('[aria-label="Ctrl"]')?.getAttribute("aria-pressed")).toBe(
    "false",
  );
  const back = new CustomEvent("stoa-native-back", { cancelable: true });
  await act(async () => {
    window.dispatchEvent(back);
  });
  expect(back.defaultPrevented).toBe(true);
  expect(textarea.readOnly).toBe(false);
  expect(document.activeElement).not.toBe(textarea);
  const nextBack = new CustomEvent("stoa-native-back", { cancelable: true });
  window.dispatchEvent(nextBack);
  expect(nextBack.defaultPrevented).toBe(false);
  expect(state.created).toBe(1);
});
afterEach(async () => {
  unmount?.();
  unmount = undefined;
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.terminalTheme;
});

test("uses the terminal pane palette and refreshes it when the preference changes", async () => {
  let dark = false;
  vi.spyOn(window, "getComputedStyle").mockImplementation(
    (element) =>
      ({
        getPropertyValue(property: string) {
          if (element === document.documentElement) {
            if (property === "--terminal-font-family") return "monospace";
            if (property === "--terminal-font-size") return "14px";
            return "";
          }
          if (property === "--terminal") return dark ? "#202020" : "#ffffff";
          if (property === "--terminal-foreground") return dark ? "#dedede" : "#24292f";
          if (property === "--terminal-cursor" || property === "--terminal-blue") return "#0969da";
          return "";
        },
      }) as CSSStyleDeclaration,
  );
  await render(true);

  expect(state.options?.theme).toEqual(
    expect.objectContaining({
      background: "#ffffff",
      foreground: "#24292f",
      cursor: "#0969da",
      blue: "#0969da",
    }),
  );

  dark = true;
  await act(async () => {
    document.documentElement.dataset.terminalTheme = "dark";
    await Promise.resolve();
  });
  expect(state.options?.theme).toEqual(
    expect.objectContaining({ background: "#202020", foreground: "#dedede" }),
  );
});

test("starts native IPC before the relay WebSocket opens", async () => {
  await render(true, false);
  expect(Socket.all).toHaveLength(1);
  expect(state.openNativeTerminal).toHaveBeenCalledTimes(1);
  expect(required(Socket.all[0]).send).not.toHaveBeenCalled();
});

test("hiding a terminal preserves its renderer, viewport and socket; only unmount disposes them", async () => {
  await render(true);
  const host = container.querySelector(".terminal-xterm");
  await render(false);
  expect(state.dispose).not.toHaveBeenCalled();
  expect(required(Socket.all[0]).close).not.toHaveBeenCalled();
  state.fit.mockClear();
  required(state.resize)();
  expect(state.fit).not.toHaveBeenCalled();
  await render(true);
  expect(container.querySelector(".terminal-xterm")).toBe(host);
  expect(state.created).toBe(1);
  expect(Socket.all).toHaveLength(1);
  expect(state.buffer.viewportY).toBe(80);
  await act(async () => {
    unmount?.();
    unmount = undefined;
  });
  expect(state.dispose).toHaveBeenCalledTimes(1);
  expect(required(Socket.all[0]).close).toHaveBeenCalledTimes(1);
});

test("inactive surfaces cannot input, claim size, or resize a previously claimed terminal", async () => {
  await render(true);
  await attach(required(Socket.all[0]));
  const host = required(container.querySelector(".terminal-xterm"));
  host.dispatchEvent(new Event("focusin"));
  expect(
    decodeTerminalFrame(required(required(Socket.all[0]).send.mock.calls[0])[0] as ArrayBuffer)
      .kind,
  ).toBe(TerminalFrameKind.resizeClaim);
  await render(false);
  required(Socket.all[0]).send.mockClear();
  required(state.data)("must not send");
  host.dispatchEvent(new Event("focusin"));
  required(state.resize)();
  expect(required(Socket.all[0]).send).not.toHaveBeenCalled();
  await render(true);
  required(state.resize)();
  expect(required(Socket.all[0]).send).not.toHaveBeenCalled();
  host.dispatchEvent(new Event("focusin"));
  required(state.data)("echo test\r");
  expect(
    required(Socket.all[0]).send.mock.calls.map(
      ([frame]) => decodeTerminalFrame(frame as ArrayBuffer).kind,
    ),
  ).toEqual([TerminalFrameKind.resizeClaim, TerminalFrameKind.input]);
});

test("does not send input or resize frames before the terminal generation is attached", async () => {
  await render(true);
  const socket = required(Socket.all[0]);
  const host = required(container.querySelector(".terminal-xterm"));
  host.dispatchEvent(new Event("focusin"));
  required(state.data)("must wait\r");
  required(state.resize)();
  expect(socket.send).not.toHaveBeenCalled();

  await attach(socket);
  host.dispatchEvent(new Event("focusin"));
  required(state.data)("ready\r");
  const frames = socket.send.mock.calls.map(([bytes]) => decodeTerminalFrame(bytes as ArrayBuffer));
  expect(frames.map((frame) => frame.kind)).toEqual([
    TerminalFrameKind.resizeClaim,
    TerminalFrameKind.input,
  ]);
  expect(frames.every((frame) => frame.generationId === generationId)).toBe(true);
});

test("shows a dropped Terminal immediately and never replays input typed during reconnect", async () => {
  await render(true);
  const first = required(Socket.all[0]);
  await attach(first);
  const terminal = required(container.querySelector(".terminal-xterm"));

  await act(() => first.close());
  expect(container.querySelector('[role="status"]')?.textContent).toContain(
    "터미널에 다시 연결하는 중…",
  );
  required(state.data)("interrupted input");

  const replacement = await vi.waitFor(() => required(Socket.all[1]));
  await act(() => {
    replacement.open();
    receive(replacement, {
      kind: TerminalFrameKind.attached,
      paneId,
      generationId,
      sequence: 0,
    });
  });
  expect(container.querySelector(".terminal-xterm")).toBe(terminal);
  expect(container.querySelector(".terminal-state")).toBeNull();
  required(state.data)("live input");
  const inputs = replacement.send.mock.calls
    .map(([frame]) => decodeTerminalFrame(frame as ArrayBuffer))
    .filter((frame) => frame.kind === TerminalFrameKind.input);
  expect(inputs.map((frame) => new TextDecoder().decode(frame.payload))).toEqual(["live input"]);
});

test("refits and republishes the claimed viewport after restoring a snapshot", async () => {
  await render(true);
  const socket = required(Socket.all[0]);
  await attach(socket);
  required(container.querySelector<HTMLElement>(".terminal-xterm")).dispatchEvent(
    new Event("focusin"),
  );
  state.fit.mockClear();
  state.terminalResize.mockClear();
  socket.send.mockClear();
  const payload = snapshot(24, 80);

  await act(async () => {
    receive(socket, {
      kind: TerminalFrameKind.snapshotStart,
      paneId,
      generationId,
      sequence: 7,
      auxiliary: payload.byteLength,
    });
    receive(socket, {
      kind: TerminalFrameKind.snapshotChunk,
      paneId,
      generationId,
      auxiliary: 0,
      payload,
    });
    receive(socket, {
      kind: TerminalFrameKind.snapshotEnd,
      paneId,
      generationId,
    });
  });

  expect(state.terminalResize).toHaveBeenCalledWith(80, 24);
  expect(state.fit).toHaveBeenCalledTimes(1);
  expect(
    socket.send.mock.calls.map(([frame]) => decodeTerminalFrame(frame as ArrayBuffer).kind),
  ).toEqual([TerminalFrameKind.resizeUpdate]);
});

function copyOutput(socket: Socket, sequence: number, data: string) {
  receive(socket, {
    kind: TerminalFrameKind.output,
    paneId,
    generationId,
    sequence,
    payload: new TextEncoder().encode(`\x1b]52;c;${data}\x07`),
  });
}

test("remote clipboard preserves Unicode and offers a user-activated retry", async () => {
  await render(true);
  const socket = required(Socket.all.at(-1));
  await attach(socket);
  const text = "한글 👋\nsecond line\n";
  const encoded = btoa(String.fromCharCode(...new TextEncoder().encode(text)));
  vi.mocked(navigator.clipboard.writeText).mockRejectedValueOnce(new Error("NotAllowedError"));
  await act(async () => copyOutput(socket, 1, encoded));
  expect(navigator.clipboard.writeText).toHaveBeenCalledWith(text);
  expect(container.textContent).toContain("터미널에서 보낸 텍스트");
  const button = [...container.querySelectorAll("button")].find(
    (node) => node.textContent === "복사",
  );
  await act(async () => required(button).click());
  expect(navigator.clipboard.writeText).toHaveBeenCalledTimes(2);
  expect(container.textContent).not.toContain("터미널에서 보낸 텍스트");
});

test("replayed, malformed and inactive clipboard output never writes the clipboard", async () => {
  await render(true);
  const socket = required(Socket.all.at(-1));
  await act(async () => {
    receive(socket, { kind: TerminalFrameKind.attached, paneId, generationId, sequence: 2 });
    copyOutput(socket, 1, btoa("old"));
    copyOutput(socket, 2, btoa("old"));
    copyOutput(socket, 3, "?");
    copyOutput(socket, 4, "%%%invalid");
    copyOutput(socket, 5, "/w==");
  });
  expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
  await render(false);
  await act(async () => copyOutput(socket, 6, btoa("hidden")));
  expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
});

test.each(["gather", "signal"])("a working loopback cancels a pending WebRTC %s", async (phase) => {
  const closePeer = vi.fn();
  class Peer extends EventTarget {
    iceGatheringState = phase === "gather" ? "gathering" : "complete";
    localDescription = {};
    createDataChannel() {
      return Object.assign(new EventTarget(), { close: vi.fn() });
    }
    async createOffer() {
      return {};
    }
    async setLocalDescription() {}
    close = closePeer;
  }
  vi.stubGlobal("RTCPeerConnection", Peer);
  const offers: AbortSignal[] = [];
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    if (String(url).endsWith("/healthz")) return new Response(null, { status: 204 });
    const body = JSON.parse(String(init?.body));
    if (body.kind === "openTerminalWebRtc") {
      expect(body.offerSdp).toBeUndefined();
      expect(body.sealed).toBe("e1.1.rpc.openTerminalWebRtc.opaque");
      const signal = required(init?.signal);
      offers.push(signal);
      return new Promise<Response>((_, reject) =>
        signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }),
      );
    }
    return Response.json({
      loopback: {
        url: "ws://127.0.0.1:57324/terminal",
        expiresAt: Date.now() / 1000 + 60,
        ticket: "test",
      },
    });
  });
  await render(true);
  if (phase === "signal") await vi.waitFor(() => expect(offers).toHaveLength(1));
  const local = required(Socket.all[1]);
  local.open();
  await attach(local);
  expect(container.querySelector('[data-route="loopback"]')).not.toBeNull();
  expect(closePeer).toHaveBeenCalledTimes(1);
  expect(offers.length).toBe(phase === "signal" ? 1 : 0);
  if (phase === "signal") expect(offers[0]?.aborted).toBe(true);
});

test("keeps the connecting overlay visible if the relay drops before the first attach completes", async () => {
  await render(true);
  const socket = required(Socket.all[0]);
  expect(container.querySelector(".terminal-state")?.textContent).toContain(
    "터미널에 연결하는 중…",
  );
  await act(async () => socket.close());
  expect(container.querySelector(".terminal-state")?.textContent).toContain(
    "터미널에 연결하는 중…",
  );
});
