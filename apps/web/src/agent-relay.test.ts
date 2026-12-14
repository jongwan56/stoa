// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import {
  AGENT_CONNECT_TIMEOUT_MS,
  AgentRelayPool,
  createSharedAgentRelay,
  refreshAgentRelay,
  watchAgentRelayResume,
} from "./agent-relay";
import { RESUME_CONNECT_DEADLINE_MS, RESUME_CONNECT_WINDOW_MS } from "./connection-activity";

vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: () => true,
    getPlatform: () => "android",
  },
}));

class Socket extends EventTarget {
  static instances: Socket[] = [];
  readyState = 0;
  bufferedAmount = 0;
  sent: Record<string, unknown>[] = [];
  constructor(readonly url: string) {
    super();
    Socket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
  receive(message: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
  }
}
function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Missing test fixture");
  return value;
}
const pools: AgentRelayPool[] = [];
function pool() {
  const result = new AgentRelayPool((url) => new Socket(url) as unknown as WebSocket);
  pools.push(result);
  return result;
}
afterEach(() => {
  for (const p of pools) p.dispose();
  pools.length = 0;
  Socket.instances = [];
  vi.useRealTimers();
});

function attach(paneId: string, attachmentId: string) {
  return JSON.stringify({
    type: "attach",
    paneId,
    attachmentId,
    streamEpoch: null,
    afterSequence: 0,
  });
}

test("a newly mounted Pane starts a fresh relay at once while an older one is silent", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", Socket);
  const earlier = createSharedAgentRelay();
  const fresh = createSharedAgentRelay();
  try {
    const first = earlier.open(
      "00000000-0000-7000-8000-000000000001",
      "00000000-0000-7000-8000-000000000003",
    );
    required(Socket.instances[0]).open();
    await vi.advanceTimersByTimeAsync(1);
    const oldSocketLostAt = performance.now();
    await vi.advanceTimersByTimeAsync(1);

    const next = fresh.open(
      "00000000-0000-7000-8000-000000000002",
      "00000000-0000-7000-8000-000000000004",
    );
    expect(Socket.instances).toHaveLength(2);
    const nextTransport = required(Socket.instances[1]);
    nextTransport.open();
    expect(first.readyState).toBe(1);
    expect(next.readyState).toBe(1);

    refreshAgentRelay(oldSocketLostAt);
    expect(first.readyState).toBe(3);
    expect(next.readyState).toBe(1);
  } finally {
    earlier.dispose();
    fresh.dispose();
    vi.unstubAllGlobals();
  }
});

test("reuses the warmed connection for sequential cold Pane mounts", async () => {
  const p = pool();
  const release = p.warm();
  const transport = required(Socket.instances[0]);
  transport.open();
  const first = p.open(
    "00000000-0000-7000-8000-000000000001",
    "00000000-0000-7000-8000-000000000003",
  );
  const firstOpen = vi.fn(() =>
    first.send(
      attach("00000000-0000-7000-8000-000000000001", "00000000-0000-7000-8000-000000000003"),
    ),
  );
  first.addEventListener("open", firstOpen);
  expect(first.readyState).toBe(0);
  await Promise.resolve();
  expect(firstOpen).toHaveBeenCalledTimes(1);
  first.close();
  expect(transport.readyState).toBe(1);
  const second = p.open(
    "00000000-0000-7000-8000-000000000002",
    "00000000-0000-7000-8000-000000000004",
  );
  second.addEventListener("open", () =>
    second.send(
      attach("00000000-0000-7000-8000-000000000002", "00000000-0000-7000-8000-000000000004"),
    ),
  );
  await Promise.resolve();
  expect(Socket.instances).toHaveLength(1);
  expect(transport.sent.map((x) => x.type)).toEqual(["attach", "detach", "attach"]);
  expect(second.readyState).toBe(1);
  second.close();
  release();
  expect(transport.readyState).toBe(3);
});

test("routes each subscription once, including multiple views of one Pane", () => {
  const p = pool();
  const a = p.open("00000000-0000-7000-8000-000000000005", "00000000-0000-7000-8000-000000000006");
  const b = p.open("00000000-0000-7000-8000-000000000005", "00000000-0000-7000-8000-000000000007");
  const other = p.open(
    "00000000-0000-7000-8000-000000000008",
    "00000000-0000-7000-8000-000000000009",
  );
  const receivedA = vi.fn();
  const receivedB = vi.fn();
  const receivedOther = vi.fn();
  a.addEventListener("message", receivedA);
  b.addEventListener("message", receivedB);
  other.addEventListener("message", receivedOther);
  const transport = required(Socket.instances[0]);
  transport.open();
  const message = {
    type: "turnState",
    paneId: "00000000-0000-7000-8000-000000000005",
    streamEpoch: "epoch",
    runtimeSequence: 2,
    state: "running",
  };
  transport.receive({
    type: "event",
    paneId: "00000000-0000-7000-8000-000000000005",
    attachmentId: "00000000-0000-7000-8000-000000000006",
    text: JSON.stringify(message),
  });
  transport.receive({
    type: "event",
    paneId: "00000000-0000-7000-8000-000000000005",
    attachmentId: "00000000-0000-7000-8000-000000000007",
    text: JSON.stringify(message),
  });
  expect(receivedA).toHaveBeenCalledTimes(1);
  expect(receivedB).toHaveBeenCalledTimes(1);
  expect(receivedOther).not.toHaveBeenCalled();
  transport.receive({
    type: "closed",
    paneId: "00000000-0000-7000-8000-000000000005",
    attachmentId: "00000000-0000-7000-8000-000000000006",
  });
  expect(a.readyState).toBe(3);
  expect(b.readyState).toBe(1);
  expect(other.readyState).toBe(1);
  expect(transport.readyState).toBe(1);
});

test("does not open a channel closed while the transport was connecting", () => {
  const p = pool();
  const release = p.warm();
  const channel = p.open("00000000-0000-7000-8000-000000000005", "attachment");
  const opened = vi.fn();
  channel.addEventListener("open", opened);
  channel.close();
  required(Socket.instances[0]).open();
  expect(opened).not.toHaveBeenCalled();
  expect(required(Socket.instances[0]).sent).toEqual([]);
  release();
});

test("reconnects the physical transport once and leaves reattachment to each Pane", async () => {
  vi.useFakeTimers();
  const p = pool();
  const release = p.warm();
  const a = p.open("00000000-0000-7000-8000-000000000010", "00000000-0000-7000-8000-000000000006");
  const b = p.open("00000000-0000-7000-8000-000000000011", "00000000-0000-7000-8000-000000000007");
  const disconnected = vi.fn();
  a.addEventListener("close", disconnected);
  b.addEventListener("close", disconnected);
  const first = required(Socket.instances[0]);
  first.open();
  first.close();
  expect(disconnected).toHaveBeenCalledTimes(2);
  const replacementA = p.open(
    "00000000-0000-7000-8000-000000000010",
    "00000000-0000-7000-8000-000000000006",
  );
  const replacementB = p.open(
    "00000000-0000-7000-8000-000000000011",
    "00000000-0000-7000-8000-000000000007",
  );
  vi.advanceTimersByTime(500);
  expect(Socket.instances).toHaveLength(2);
  const second = required(Socket.instances[1]);
  second.open();
  expect(replacementA.readyState).toBe(1);
  expect(replacementB.readyState).toBe(1);
  // A late event from the old physical socket cannot close a new logical channel.
  first.receive({
    type: "closed",
    paneId: "00000000-0000-7000-8000-000000000010",
    attachmentId: "00000000-0000-7000-8000-000000000006",
  });
  expect(replacementA.readyState).toBe(1);
  release();
  replacementA.close();
  replacementB.close();
  vi.advanceTimersByTime(20_000);
  expect(Socket.instances).toHaveLength(2);
});

test("keeps an unrelated Pane connected when one attachment retries", async () => {
  const p = pool();
  const release = p.warm();
  const a = p.open("00000000-0000-7000-8000-000000000010", "00000000-0000-7000-8000-000000000006");
  const b = p.open("00000000-0000-7000-8000-000000000011", "00000000-0000-7000-8000-000000000007");
  const transport = required(Socket.instances[0]);
  transport.open();
  a.close();
  const retry = p.open(
    "00000000-0000-7000-8000-000000000010",
    "00000000-0000-7000-8000-000000000012",
  );
  await Promise.resolve();
  expect(Socket.instances).toHaveLength(1);
  expect(b.readyState).toBe(1);
  expect(retry.readyState).toBe(1);
  transport.receive({
    type: "closed",
    paneId: "00000000-0000-7000-8000-000000000010",
    attachmentId: "00000000-0000-7000-8000-000000000006",
  });
  expect(retry.readyState).toBe(1);
  expect(() =>
    retry.send(
      attach("00000000-0000-7000-8000-000000000011", "00000000-0000-7000-8000-000000000007"),
    ),
  ).toThrow("different attachment");
  release();
});

test("keeps a relay that delivered another Pane's frame during a timeout and control reconnect", async () => {
  vi.useFakeTimers();
  const p = pool();
  const active = p.open(
    "00000000-0000-7000-8000-000000000010",
    "00000000-0000-7000-8000-000000000006",
  );
  const waiting = p.open(
    "00000000-0000-7000-8000-000000000011",
    "00000000-0000-7000-8000-000000000007",
  );
  const transport = required(Socket.instances[0]);
  transport.open();
  vi.advanceTimersByTime(10);
  const since = performance.now();
  vi.advanceTimersByTime(10);
  transport.receive({
    type: "event",
    paneId: active.paneId,
    attachmentId: active.attachmentId,
    text: "{}",
  });
  p.refreshAfterControlRecovery(since);
  waiting.close({ responseTimeoutSince: since });
  await vi.advanceTimersByTimeAsync(500);
  expect(Socket.instances).toHaveLength(1);
  expect(active.readyState).toBe(1);
  expect(waiting.readyState).toBe(3);
});

test("waits for a closing transport before opening its replacement", () => {
  vi.useFakeTimers();
  const p = pool();
  const release = p.warm();
  const existing = p.open(
    "00000000-0000-7000-8000-000000000010",
    "00000000-0000-7000-8000-000000000006",
  );
  const first = required(Socket.instances[0]);
  first.open();
  first.readyState = 2;
  const pending = p.open(
    "00000000-0000-7000-8000-000000000011",
    "00000000-0000-7000-8000-000000000007",
  );
  expect(Socket.instances).toHaveLength(1);
  first.close();
  expect(existing.readyState).toBe(3);
  expect(pending.readyState).toBe(3);
  vi.advanceTimersByTime(500);
  expect(Socket.instances).toHaveLength(2);
  release();
});

test("replaces a suspended transport once on Android resume and closes stale Pane channels", () => {
  const p = pool();
  const release = p.warm();
  const stop = watchAgentRelayResume(p);
  const first = required(Socket.instances[0]);
  first.open();
  const channel = p.open("00000000-0000-7000-8000-000000000010", "attachment");
  const closed = vi.fn();
  channel.addEventListener("close", closed);
  window.dispatchEvent(new CustomEvent("stoa-native-lifecycle", { detail: { isActive: false } }));
  window.dispatchEvent(new CustomEvent("stoa-native-lifecycle", { detail: { isActive: true } }));
  window.dispatchEvent(new CustomEvent("stoa-native-lifecycle", { detail: { isActive: true } }));
  expect(first.readyState).toBe(3);
  expect(closed).toHaveBeenCalledOnce();
  expect(Socket.instances).toHaveLength(2);
  const replacement = p.open("00000000-0000-7000-8000-000000000010", "new-attachment");
  required(Socket.instances[1]).open();
  expect(replacement.readyState).toBe(1);
  stop();
  release();
  replacement.close();
});

test("a stalled physical handshake is replaced even if close never fires", async () => {
  vi.useFakeTimers();
  const p = pool();
  const release = p.warm();
  const first = required(Socket.instances[0]);
  first.close = () => {
    first.readyState = 3;
  };
  const channel = p.open("00000000-0000-7000-8000-000000000010", "attachment");
  const closed = vi.fn();
  channel.addEventListener("close", closed);
  await vi.advanceTimersByTimeAsync(AGENT_CONNECT_TIMEOUT_MS);
  expect(closed).toHaveBeenCalledOnce();
  expect(channel.closeReason).toBe("transport");
  await vi.advanceTimersByTimeAsync(500);
  expect(Socket.instances).toHaveLength(2);
  const second = required(Socket.instances[1]);
  second.open();
  // An old handshake completing late cannot clear the current transport or its channels.
  first.open();
  expect(first.readyState).toBe(3);
  expect(p.ready()).toBe(true);
  await vi.advanceTimersByTimeAsync(2 * AGENT_CONNECT_TIMEOUT_MS);
  expect(Socket.instances).toHaveLength(2);
  release();
});

test("an initially hidden Android client makes no physical attempt until visible", async () => {
  vi.useFakeTimers();
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const p = pool();
  const stop = watchAgentRelayResume(p);
  const release = p.warm();
  const channel = p.open("00000000-0000-7000-8000-000000000010", "attachment");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(Socket.instances).toHaveLength(0);
  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  expect(Socket.instances).toHaveLength(1);
  required(Socket.instances[0]).open();
  expect(channel.readyState).toBe(1);
  stop();
  channel.close();
  release();
  visibility.mockRestore();
});

function lifecycle(isActive: boolean) {
  window.dispatchEvent(new CustomEvent("stoa-native-lifecycle", { detail: { isActive } }));
}

test("after an Android resume an unopened transport is replaced at once", async () => {
  vi.useFakeTimers();
  const p = pool();
  const release = p.warm();
  const stop = watchAgentRelayResume(p);
  required(Socket.instances[0]).open();
  const channel = p.open("00000000-0000-7000-8000-000000000010", "attachment");
  lifecycle(false);
  lifecycle(true);
  const resumed = required(Socket.instances[1]);
  const replacement = p.open("00000000-0000-7000-8000-000000000010", "after-resume");
  const closed = vi.fn();
  replacement.addEventListener("close", closed);
  await vi.advanceTimersByTimeAsync(RESUME_CONNECT_DEADLINE_MS);
  expect(resumed.readyState).toBe(3);
  expect(closed).toHaveBeenCalledOnce();
  expect(replacement.closeReason).toBe("transport");
  // Fake timers run a zero delay set inside another timer one millisecond later.
  await vi.advanceTimersByTimeAsync(1);
  expect(Socket.instances).toHaveLength(3);
  required(Socket.instances[2]).open();
  expect(p.ready()).toBe(true);
  stop();
  channel.close();
  release();
});

test("an opened transport ends the short resume deadline", async () => {
  vi.useFakeTimers();
  const p = pool();
  const release = p.warm();
  const stop = watchAgentRelayResume(p);
  required(Socket.instances[0]).open();
  lifecycle(false);
  lifecycle(true);
  required(Socket.instances[1]).open();
  required(Socket.instances[1]).close();
  await vi.advanceTimersByTimeAsync(500);
  const later = required(Socket.instances[2]);
  await vi.advanceTimersByTimeAsync(RESUME_CONNECT_DEADLINE_MS);
  expect(later.readyState).toBe(0);
  expect(Socket.instances).toHaveLength(3);
  stop();
  release();
});

test("the resume deadline lasts only for the resume window", async () => {
  vi.useFakeTimers();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const p = pool();
  const release = p.warm();
  p.setActive(false);
  p.setActive(true, true);
  now = RESUME_CONNECT_WINDOW_MS;
  required(Socket.instances[1]).close();
  await vi.advanceTimersByTimeAsync(500);
  const late = required(Socket.instances[2]);
  await vi.advanceTimersByTimeAsync(RESUME_CONNECT_DEADLINE_MS);
  expect(late.readyState).toBe(0);
  release();
  vi.restoreAllMocks();
});

test("a resume that is not an Android foreground return keeps the full deadline", async () => {
  vi.useFakeTimers();
  const p = pool();
  const release = p.warm();
  p.setActive(false);
  p.setActive(true);
  const recovered = required(Socket.instances[1]);
  await vi.advanceTimersByTimeAsync(RESUME_CONNECT_DEADLINE_MS);
  expect(recovered.readyState).toBe(0);
  await vi.advanceTimersByTimeAsync(AGENT_CONNECT_TIMEOUT_MS - RESUME_CONNECT_DEADLINE_MS);
  expect(recovered.readyState).toBe(3);
  release();
});

test("a network estimated as slow keeps the full deadline after a resume", async () => {
  vi.useFakeTimers();
  Object.defineProperty(navigator, "connection", {
    configurable: true,
    value: { effectiveType: "3g" },
  });
  try {
    const p = pool();
    const release = p.warm();
    p.setActive(false);
    p.setActive(true, true);
    const resumed = required(Socket.instances[1]);
    await vi.advanceTimersByTimeAsync(RESUME_CONNECT_DEADLINE_MS);
    expect(resumed.readyState).toBe(0);
    release();
  } finally {
    Reflect.deleteProperty(navigator, "connection");
  }
});

test("an offline hint keeps the transport retrying and a network return skips its backoff", async () => {
  vi.useFakeTimers();
  const p = pool();
  const release = p.warm();
  const stop = watchAgentRelayResume(p);
  required(Socket.instances[0]).close();
  window.dispatchEvent(new Event("offline"));
  await vi.advanceTimersByTimeAsync(500);
  expect(Socket.instances).toHaveLength(2);
  required(Socket.instances[1]).close();
  // The second retry waits 1 s; the network's return opens it at once.
  window.dispatchEvent(new Event("online"));
  expect(Socket.instances).toHaveLength(3);
  // An open or opening transport is never replaced by a network event.
  window.dispatchEvent(new Event("online"));
  expect(Socket.instances).toHaveLength(3);
  stop();
  release();
});
