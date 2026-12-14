// @vitest-environment jsdom
import { type Child, mount } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "./api";
import { RESUME_CONNECT_DEADLINE_MS } from "./connection-activity";
import { PROTOCOL_MAJOR } from "./generated/protocol";
import type { BootstrapSnapshot } from "./generated/v3-bootstrap.schema";
import { nativeEnvironment } from "./native-bridge";
import { CONTROL_DEADLINE_MS } from "./projection-sync";
import { recordTelemetry } from "./telemetry";
import { projectionConnection } from "./use-projection";

const platform = vi.hoisted(() => ({ android: false }));
vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: () => platform.android,
    getPlatform: () => (platform.android ? "android" : "web"),
  },
}));

vi.mock("./native-bridge", () => ({ nativeEnvironment: vi.fn() }));
vi.mock("./control-socket", () => ({
  // biome-ignore lint/complexity/useArrowFunction: Vitest needs a constructible mock for new.
  NativeControlSocket: vi.fn(function () {
    return new Socket("native");
  }),
}));

vi.mock("./api", () => ({ api: { bootstrap: vi.fn() } }));
vi.mock("./telemetry", () => ({
  observeProjectionSequence: vi.fn(),
  recordTelemetry: vi.fn(),
  startTelemetrySpan: () => vi.fn(),
  startTransportOpen: () => vi.fn(),
}));
const initial: BootstrapSnapshot = {
  sequence: 1,
  workspaceIndex: { revision: 0, workspaceIds: [] },
  workspaces: [],
  tabs: [],
  daemons: [],
};
class Socket {
  static CONNECTING = 0;
  static OPEN = 1;
  static instances: Socket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  sent: Record<string, unknown>[] = [];
  constructor(public url: string) {
    Socket.instances.push(this);
  }
  send(text: string) {
    if (this.readyState !== 1) throw new Error("not open");
    this.sent.push(JSON.parse(text));
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  receive(value: unknown) {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(value) }));
  }
  welcome(sequence = 1) {
    this.open();
    this.receive({
      type: "welcome",
      protocolMajor: PROTOCOL_MAJOR,
      sequence,
      oldestReplaySequence: 1,
    });
  }
}
/** The view runs its writes at once; this keeps the tests' steps awaited in order. */
const act = async (step: () => unknown) => {
  await step();
};
let unmount: (() => void) | null = null;
let container: HTMLDivElement;
const root = {
  render(view: Child) {
    unmount?.();
    unmount = view == null ? null : mount(view, container);
  },
  unmount() {
    unmount?.();
    unmount = null;
  },
};
const identity = { connected: vi.fn(), changed: vi.fn() };
const versions = { connected: vi.fn(), changed: vi.fn() };
const onControlRecovery = vi.fn();
function Harness() {
  const { projection, connection } = projectionConnection(
    initial,
    true,
    identity,
    undefined,
    onControlRecovery,
    undefined,
    versions,
  );
  return (
    <div>
      {connection}:{() => projection()?.sequence}
    </div>
  );
}
beforeEach(async () => {
  platform.android = false;
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", Socket);
  Socket.instances = [];
  vi.mocked(nativeEnvironment).mockReset().mockResolvedValue(null);
  vi.mocked(recordTelemetry).mockClear();
  identity.connected.mockClear();
  identity.changed.mockClear();
  versions.connected.mockClear();
  versions.changed.mockClear();
  vi.mocked(api.bootstrap).mockReset().mockResolvedValue(initial);
  container = document.createElement("div");
  document.body.append(container);
  await act(async () => root.render(<Harness />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
test("a half-open connection stops claiming online and reconnects with the authoritative cursor", async () => {
  const first = Socket.instances[0];
  if (!first) throw new Error("missing socket");
  await act(async () => first.welcome());
  expect(container.textContent).toBe("online:1");
  await act(async () => vi.advanceTimersByTimeAsync(CONTROL_DEADLINE_MS));
  expect(first.readyState).toBe(3);
  expect(container.textContent).toBe("reconnecting:1");
  await act(async () => vi.advanceTimersByTimeAsync(1_000));
  const second = Socket.instances[1];
  if (!second) throw new Error("missing socket");
  await act(async () => second.welcome());
  expect(second.sent[0]).toMatchObject({
    type: "hello",
    resumeAfter: 1,
    capabilities: [],
  });
  const nonce = second.sent.find((message) => message.type === "ping")?.nonce;
  await act(async () => second.receive({ type: "pong", nonce }));
  expect(container.textContent).toBe("online:1");
});
test("a slow replay after the welcome is awaited on the same socket, never cut off by a clock", async () => {
  const socket = Socket.instances[0];
  if (!socket) throw new Error("missing socket");
  await act(async () => socket.welcome(3));
  const check = socket.sent.find((message) => message.afterSequence === 1);
  expect(check).toBeDefined();
  await act(async () => vi.advanceTimersByTimeAsync(5_000));
  expect(socket.readyState).toBe(1);
  expect(api.bootstrap).not.toHaveBeenCalled();
  await act(async () =>
    socket.receive({ type: "changeBatch", batch: { sequence: 2, changes: [] } }),
  );
  await act(async () =>
    socket.receive({ type: "changeBatch", batch: { sequence: 3, changes: [] } }),
  );
  expect(container.textContent).toBe("online:3");
  // The Server's answer arriving after the replay changes nothing.
  await act(async () => socket.receive({ type: "pong", nonce: check?.nonce }));
  expect(api.bootstrap).not.toHaveBeenCalled();
  expect(Socket.instances).toHaveLength(1);
});
test("focus during handshake does not send on a CONNECTING socket", async () => {
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(Socket.instances[0]?.sent).toHaveLength(0);
});
test("a healthy foreground check coalesces wake events and honors scope invalidation at the same sequence", async () => {
  const socket = Socket.instances[0];
  if (!socket) throw new Error("missing socket");
  await act(async () => socket.welcome(1));
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const checks = socket.sent.filter((message) => message.afterSequence === 1);
  expect(checks).toHaveLength(1);
  expect(api.bootstrap).not.toHaveBeenCalled();
  await act(async () => socket.receive({ type: "snapshotRequired", sequence: 1 }));
  await act(async () => socket.receive({ type: "pong", nonce: checks[0]?.nonce }));
  expect(api.bootstrap).toHaveBeenCalledOnce();
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(socket.sent.filter((message) => message.afterSequence === 1)).toHaveLength(2);
});

test("news arriving while a snapshot is read reads again rather than keeping the earlier read", async () => {
  const socket = Socket.instances[0];
  if (!socket) throw new Error("missing socket");
  await act(async () => socket.welcome(1));
  const reads: ((value: BootstrapSnapshot) => void)[] = [];
  vi.mocked(api.bootstrap).mockImplementation(
    () =>
      new Promise((resolve) => {
        reads.push(resolve);
      }),
  );
  await act(async () => socket.receive({ type: "snapshotRequired", sequence: 2 }));
  await act(async () => socket.receive({ type: "snapshotRequired", sequence: 3 }));
  expect(api.bootstrap).toHaveBeenCalledOnce();
  await act(async () => reads[0]?.({ ...initial, sequence: 2 }));
  await vi.waitFor(() => expect(api.bootstrap).toHaveBeenCalledTimes(2));
  await act(async () => reads[1]?.({ ...initial, sequence: 3 }));
  await vi.waitFor(() => expect(container.textContent).toBe("online:3"));
});

test("a socket that never welcomes is replaced, and stale socket messages cannot mutate state", async () => {
  const old = Socket.instances[0];
  if (!old) throw new Error("missing socket");
  await act(async () => vi.advanceTimersByTimeAsync(CONTROL_DEADLINE_MS + 1_000));
  expect(Socket.instances).toHaveLength(2);
  await act(async () => old.receive({ type: "changeBatch", batch: { sequence: 2, changes: [] } }));
  expect(container.textContent).toBe("reconnecting:1");
});

async function failThreeHandshakes() {
  for (let i = 0; i < 3; i++) {
    await act(async () => vi.advanceTimersByTimeAsync(CONTROL_DEADLINE_MS));
    await act(async () => vi.advanceTimersByTimeAsync(500));
  }
}
function enableNativeControl() {
  vi.mocked(nativeEnvironment).mockResolvedValue({
    protocolMajor: 2,
    protocolMinor: 6,
    shellVersion: "0.2.37",
    platform: "macos",
    appOrigin: window.location.origin,
    capabilities: ["controlSocketV1"],
  });
}
test("three stalled browser handshakes switch to native and resume from the latest projection", async () => {
  enableNativeControl();
  await failThreeHandshakes();
  expect(Socket.instances.map((s) => s.url === "native")).toEqual([false, false, false, true]);
  const native = Socket.instances.at(-1);
  if (!native) throw new Error("missing native socket");
  vi.mocked(api.bootstrap).mockResolvedValue({ ...initial, sequence: 4 });
  await act(async () => window.dispatchEvent(new Event("focus")));
  await act(async () => native.welcome(4));
  expect(native.sent[0]).toMatchObject({ type: "hello", resumeAfter: 4 });
  expect(container.textContent).toBe("online:4");
  expect(recordTelemetry).toHaveBeenCalledWith(
    "sync.transport_fallback",
    expect.objectContaining({ values: { attempts: 3 } }),
  );
  await act(async () => native.close());
  await act(async () => vi.advanceTimersByTimeAsync(500));
  expect(Socket.instances.at(-1)?.url).toBe("native");
});
test("browsers keep ordinary reconnects", async () => {
  await failThreeHandshakes();
  expect(Socket.instances).toHaveLength(4);
  expect(Socket.instances.every((s) => s.url !== "native")).toBe(true);
});
test("a successful handshake resets failures before native escalation", async () => {
  enableNativeControl();
  await act(async () => vi.advanceTimersByTimeAsync(CONTROL_DEADLINE_MS + 500));
  await act(async () => Socket.instances.at(-1)?.welcome());
  await act(async () => Socket.instances.at(-1)?.close());
  await act(async () => vi.advanceTimersByTimeAsync(500));
  expect(Socket.instances.at(-1)?.url).not.toBe("native");
  expect(nativeEnvironment).not.toHaveBeenCalled();
});
test("unmount during capability lookup cannot create a leaked native socket", async () => {
  let resolveEnvironment: (value: Awaited<ReturnType<typeof nativeEnvironment>>) => void = () => {};
  const environment = new Promise<Awaited<ReturnType<typeof nativeEnvironment>>>((resolve) => {
    resolveEnvironment = resolve;
  });
  vi.mocked(nativeEnvironment).mockReturnValue(environment);
  await failThreeHandshakes();
  expect(Socket.instances).toHaveLength(3);
  await act(async () => root.render(null));
  await act(async () =>
    resolveEnvironment({
      protocolMajor: 2,
      protocolMinor: 6,
      shellVersion: "0.2.37",
      platform: "macos",
      appOrigin: window.location.origin,
      capabilities: ["controlSocketV1"],
    }),
  );
  expect(Socket.instances).toHaveLength(3);
});

test("a failing native route eventually retries the browser carrier", async () => {
  enableNativeControl();
  await failThreeHandshakes();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await act(async () => vi.advanceTimersByTimeAsync(CONTROL_DEADLINE_MS + 500));
  }
  expect(Socket.instances.map((s) => s.url === "native")).toEqual([
    false,
    false,
    false,
    true,
    true,
    true,
    false,
  ]);
  await act(async () => Socket.instances.at(-1)?.welcome());
  expect(container.textContent).toBe("online:1");
});

test("an unresponsive capability lookup cannot stop browser reconnection", async () => {
  vi.mocked(nativeEnvironment).mockReturnValue(new Promise(() => {}));
  await failThreeHandshakes();
  await act(async () => vi.advanceTimersByTimeAsync(1_000));
  expect(Socket.instances).toHaveLength(4);
  expect(Socket.instances.at(-1)?.url).not.toBe("native");
});
test("title and version announcements reach their readers on each connection", async () => {
  const first = Socket.instances[0];
  if (!first) throw new Error("missing socket");
  await act(async () => first.welcome());
  expect(identity.connected).toHaveBeenCalledOnce();
  expect(versions.connected).toHaveBeenCalledOnce();
  await act(async () => first.receive({ type: "identitiesChanged" }));
  expect(identity.changed).toHaveBeenCalledOnce();
  await act(async () => first.receive({ type: "versionsChanged", daemonId: null }));
  expect(versions.changed).toHaveBeenCalledOnce();
  // Activity counts follow the layout a snapshot brings.
  await act(async () => first.receive({ type: "snapshotRequired", sequence: 1 }));
  expect(versions.changed).toHaveBeenCalledTimes(2);
  expect(first.readyState).toBe(1);

  await act(async () => first.close());
  await act(async () => vi.advanceTimersByTimeAsync(1_000));
  const second = Socket.instances[1];
  if (!second) throw new Error("missing socket");
  await act(async () => second.welcome());
  expect(identity.connected).toHaveBeenCalledTimes(2);
  expect(versions.connected).toHaveBeenCalledTimes(2);
});

test("Android control stops retries while suspended and resumes immediately after both wake signals", async () => {
  await act(async () => root.render(null));
  platform.android = true;
  await act(async () => root.render(<Harness />));
  for (const delay of [500, 1000, 2000, 4000, 8000]) {
    await act(async () => Socket.instances.at(-1)?.close());
    await act(async () => vi.advanceTimersByTimeAsync(delay));
  }
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const native = (isActive: boolean) =>
    window.dispatchEvent(new CustomEvent("stoa-native-lifecycle", { detail: { isActive } }));
  await act(async () => {
    native(false);
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const count = Socket.instances.length;
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(Socket.instances).toHaveLength(count);
  visibility.mockReturnValue("visible");
  await act(async () => document.dispatchEvent(new Event("visibilitychange")));
  expect(Socket.instances).toHaveLength(count);
  await act(async () => {
    native(true);
    window.dispatchEvent(new Event("focus"));
    native(true);
  });
  expect(Socket.instances).toHaveLength(count + 1);
  await act(async () => Socket.instances.at(-1)?.welcome());
  expect(container.textContent).toBe("online:1");
});

test("an offline hint keeps reconnecting and a network return skips the remaining backoff", async () => {
  await failThreeHandshakes();
  await act(async () => window.dispatchEvent(new Event("offline")));
  await act(async () => vi.advanceTimersByTimeAsync(CONTROL_DEADLINE_MS));
  const count = Socket.instances.length;
  // A WebView can report offline after the network is back; retries must not stop on it.
  await act(async () => vi.advanceTimersByTimeAsync(500));
  expect(Socket.instances).toHaveLength(count + 1);
  await act(async () => vi.advanceTimersByTimeAsync(CONTROL_DEADLINE_MS));
  await act(async () => window.dispatchEvent(new Event("online")));
  expect(Socket.instances).toHaveLength(count + 2);
  await act(async () => Socket.instances.at(-1)?.welcome());
  expect(container.textContent).toBe("online:1");
});

async function resumeAndroid() {
  await act(async () => root.render(null));
  platform.android = true;
  await act(async () => root.render(<Harness />));
  await act(async () => Socket.instances.at(-1)?.welcome());
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await act(async () => document.dispatchEvent(new Event("visibilitychange")));
  visibility.mockReturnValue("visible");
  await act(async () => document.dispatchEvent(new Event("visibilitychange")));
  const resumed = Socket.instances.at(-1);
  if (resumed?.readyState !== 0) throw new Error("missing resumed socket");
  return resumed;
}

test("after an Android resume an unopened control attempt is replaced at once", async () => {
  const resumed = await resumeAndroid();
  const count = Socket.instances.length;
  await act(async () => vi.advanceTimersByTimeAsync(RESUME_CONNECT_DEADLINE_MS));
  expect(resumed.readyState).toBe(3);
  expect(Socket.instances).toHaveLength(count + 1);
  expect(recordTelemetry).toHaveBeenCalledWith("sync.hello_timeout", {
    tags: { route: "websocket", deadline: "resume" },
    values: { readyState: 0 },
  });
  await act(async () => Socket.instances.at(-1)?.welcome());
  expect(container.textContent).toBe("online:1");
});

test("an opened control attempt after a resume keeps the full hello deadline", async () => {
  const resumed = await resumeAndroid();
  await act(async () => resumed.open());
  await act(async () => vi.advanceTimersByTimeAsync(CONTROL_DEADLINE_MS - 1));
  expect(resumed.readyState).toBe(1);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(resumed.readyState).toBe(3);
  expect(recordTelemetry).toHaveBeenCalledWith("sync.hello_timeout", {
    tags: { route: "websocket", deadline: "normal" },
    values: { readyState: 1 },
  });
});

test("a connection after the resume ends the short deadline for later attempts", async () => {
  await resumeAndroid();
  await act(async () => Socket.instances.at(-1)?.welcome());
  await act(async () => Socket.instances.at(-1)?.close());
  await act(async () => vi.advanceTimersByTimeAsync(500));
  const later = Socket.instances.at(-1);
  await act(async () => vi.advanceTimersByTimeAsync(RESUME_CONNECT_DEADLINE_MS));
  expect(later?.readyState).toBe(0);
  expect(Socket.instances.at(-1)).toBe(later);
});

test("network recovery outside Android keeps the full connection deadline", async () => {
  await act(async () => Socket.instances[0]?.welcome());
  await act(async () => Socket.instances[0]?.close());
  const count = Socket.instances.length;
  await act(async () => window.dispatchEvent(new Event("online")));
  expect(Socket.instances).toHaveLength(count + 1);
  const recovered = Socket.instances.at(-1);
  await act(async () => vi.advanceTimersByTimeAsync(RESUME_CONNECT_DEADLINE_MS));
  expect(recovered?.readyState).toBe(0);
  expect(Socket.instances.at(-1)).toBe(recovered);
});

test("notifies companion relays when the control socket recovers after a disconnect", async () => {
  onControlRecovery.mockClear();
  await act(async () => Socket.instances[0]?.welcome());
  expect(onControlRecovery).not.toHaveBeenCalled();
  const lostAt = performance.now();
  await act(async () => Socket.instances[0]?.close());
  await act(async () => vi.advanceTimersByTimeAsync(500));
  await act(async () => Socket.instances.at(-1)?.welcome());
  expect(onControlRecovery).toHaveBeenCalledTimes(1);
  expect(onControlRecovery).toHaveBeenCalledWith(lostAt);
});
