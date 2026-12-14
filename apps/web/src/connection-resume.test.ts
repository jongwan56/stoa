// @vitest-environment jsdom
import { Blob as NodeBlob } from "node:buffer";
import { createPaneModel } from "@stoa/agent-core/pane-model";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { AgentPaneConnection } from "./agent-pane-connection";
import { AgentRelayPool, watchAgentRelayResume } from "./agent-relay";
import { AgentWorkConnection } from "./agent-work-connection";
import { watchConnectionActivity } from "./connection-activity";

const platform = vi.hoisted(() => ({ android: true }));
vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: () => platform.android,
    getPlatform: () => (platform.android ? "android" : "web"),
  },
}));
vi.mock("./agent-direct", () => ({ deferDirectAgent: vi.fn(), openAgentSocket: vi.fn() }));
vi.mock("./host-files", () => ({ hostDownloadUrl: vi.fn() }));
vi.mock("./telemetry", () => ({
  recordTelemetry: vi.fn(),
  recordConnectNetwork: vi.fn(),
  startTransportOpen: () => vi.fn(),
  networkClass: () => undefined,
  errorFingerprint: () => ({}),
  startTelemetrySpan: () => vi.fn(),
}));

const agentId = "00000000-0000-7000-8000-000000000001";
const workId = "00000000-0000-7000-8000-000000000002";
class Socket extends EventTarget {
  readyState = 0;
  bufferedAmount = 0;
  sent: Array<Record<string, unknown>> = [];
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
  receive(message: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
  }
  rejectAttachments() {
    for (const paneId of [agentId, workId]) {
      const attach = this.sent.findLast((m) => m.type === "attach" && m.paneId === paneId);
      if (!attach) throw new Error("Missing attachment");
      this.receive({ type: "closed", paneId, attachmentId: attach.attachmentId });
    }
  }
  reply(paneId: string, message: Record<string, unknown>) {
    const attach = this.sent.findLast((m) => m.type === "attach" && m.paneId === paneId);
    if (!attach) throw new Error("Missing attachment");
    this.receive({
      type: "event",
      paneId,
      attachmentId: attach.attachmentId,
      text: JSON.stringify({ paneId, attachmentId: attach.attachmentId, ...message }),
    });
  }
  ready(state: "idle" | "running" | "completed" = "idle") {
    this.reply(agentId, {
      type: "snapshot",
      transferId: crypto.randomUUID(),
      chunkIndex: 0,
      chunkCount: 1,
      snapshot: {
        streamEpoch: "epoch",
        runtimeSequence: 1,
        state,
        items: [],
        historyComplete: true,
        providerState: {},
      },
    });
    const attach = this.sent.findLast((m) => m.type === "attach" && m.paneId === workId);
    this.reply(workId, {
      type: "provider",
      streamEpoch: "work",
      runtimeSequence: 0,
      envelope: { attachmentId: attach?.attachmentId, workspaceReady: true },
    });
  }
}
const cleanup: Array<() => void> = [];
beforeEach(() => {
  vi.useFakeTimers();
  platform.android = true;
});
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
function native(isActive: boolean) {
  window.dispatchEvent(new CustomEvent("stoa-native-lifecycle", { detail: { isActive } }));
}
function setup() {
  const sockets: Socket[] = [];
  const pool = new AgentRelayPool(() => {
    const socket = new Socket();
    sockets.push(socket);
    return socket as unknown as WebSocket;
  });
  const stop = watchAgentRelayResume(pool);
  const release = pool.warm();
  const model = createPaneModel(`stoa:${agentId}`);
  const conversation = { snapshot: vi.fn(), event: vi.fn(), setConnected: vi.fn(), model };
  const agent = new AgentPaneConnection({
    paneId: agentId,
    provider: "codex",
    conversation,
    connectSocket: (pane, attachment) => pool.open(pane, attachment),
    connected: vi.fn(),
    notify: vi.fn(),
    opened: vi.fn(),
  });
  const work = new AgentWorkConnection({
    paneId: workId,
    kind: "file",
    connected: vi.fn(),
    message: vi.fn(),
    error: vi.fn(),
    replaced: vi.fn(),
    connectSocket: (pane, attachment) => pool.open(pane, attachment),
  });
  agent.start();
  work.start();
  cleanup.push(() => {
    model.dispose();
    agent.close();
    work.close();
    stop();
    release();
    pool.dispose();
  });
  const last = () => {
    const socket = sockets.at(-1);
    if (!socket) throw new Error("Missing physical socket");
    return socket;
  };
  return { sockets, pool, last, agent, work, conversation };
}

test.each(["agent", "work"] as const)(
  "%s first-response timeout replaces a silent shared socket even without a close event",
  async (kind) => {
    const t = setup();
    const paneId = kind === "agent" ? agentId : workId;
    (kind === "agent" ? t.work : t.agent).close();
    const first = t.last();
    vi.spyOn(first, "close").mockImplementation(() => {});
    await vi.advanceTimersByTimeAsync(2_000);
    first.open();
    const attach = first.sent.find((message) => message.type === "attach");
    expect(attach?.paneId).toBe(paneId);
    await vi.advanceTimersByTimeAsync(8_500);
    expect(t.sockets).toHaveLength(2);
    const replacement = t.last();
    expect(first.sent.map(({ type }) => type)).toEqual(["attach"]);
    replacement.open();
    expect(replacement.sent[0]).toMatchObject({ type: "attach", paneId });
    expect(replacement.sent[0]?.attachmentId).not.toBe(attach?.attachmentId);
  },
);

test("control recovery reattaches a running Agent on a silent socket and reads its completed state", async () => {
  const t = setup();
  const first = t.last();
  first.open();
  first.ready("running");
  expect(t.conversation.model.link.peek()).toMatchObject({ state: "running", ready: true });
  await vi.advanceTimersByTimeAsync(1);
  t.pool.refreshAfterControlRecovery(performance.now());
  await vi.advanceTimersByTimeAsync(1);
  expect(t.sockets).toHaveLength(2);
  expect(first.readyState).toBe(3);
  t.last().open();
  t.last().ready("completed");
  expect(t.conversation.model.link.peek()).toMatchObject({ state: "completed", ready: true });
});

test("Android resume bypasses accumulated physical retry and immediately attaches Agent and work Panes", async () => {
  const t = setup();
  for (const delay of [500, 1000, 2000, 4000, 8000]) {
    t.last().close();
    await vi.advanceTimersByTimeAsync(delay);
  }
  native(false);
  const count = t.sockets.length;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(t.sockets).toHaveLength(count);
  native(true);
  t.last().open();
  await vi.advanceTimersByTimeAsync(0);
  expect(t.sockets).toHaveLength(count + 1);
  expect(
    t
      .last()
      .sent.filter((m) => m.type === "attach")
      .map((m) => m.paneId)
      .sort(),
  ).toEqual([agentId, workId]);
  native(true);
  window.dispatchEvent(new Event("focus"));
  document.dispatchEvent(new Event("visibilitychange"));
  expect(t.sockets).toHaveLength(count + 1);
});

test("a short background visit cancels pending per-Pane backoff even with no live channels", async () => {
  const t = setup();
  t.last().open();
  for (const delay of [500, 1000, 2000, 4000, 8000]) {
    t.last().rejectAttachments();
    await vi.advanceTimersByTimeAsync(delay);
  }
  t.last().rejectAttachments(); // Both logical channels now have a ten-second retry pending.
  native(false);
  await vi.advanceTimersByTimeAsync(1_000);
  native(true);
  t.last().open();
  await vi.advanceTimersByTimeAsync(0);
  expect(t.last().sent.filter((m) => m.type === "attach")).toHaveLength(2);
});

test("suspension retains an unacknowledged send's operation ID and never replays an ambiguous work write", async () => {
  const t = setup();
  t.last().open();
  t.last().ready();
  const sent = t.agent.call("send", [{ text: "resume test" }, "message", "interrupt"]);
  const original = t.last().sent.find((m) => m.type === "providerAction" && m.paneId === agentId);
  expect(original).toBeDefined();
  const work = t.work.call("protocol", [{ type: "write_file_request" }]);
  const rejected = expect(work).rejects.toThrow("Host 연결");
  native(false);
  await rejected;
  await vi.advanceTimersByTimeAsync(30_000);
  native(true);
  t.last().open();
  await vi.advanceTimersByTimeAsync(0);
  expect(t.last().sent.map((m) => m.type)).toEqual(["attach", "attach"]);
  t.last().ready();
  const replay = t.last().sent.find((m) => m.type === "providerAction");
  expect(replay).toMatchObject({
    operationId: original?.operationId,
    paneId: agentId,
    action: original?.action,
  });
  expect(replay?.attachmentId).not.toBe(original?.attachmentId);
  t.last().reply(agentId, {
    type: "commandReceipt",
    operationId: replay?.operationId,
    accepted: true,
    code: "accepted",
  });
  await expect(sent).resolves.toBeUndefined();
  expect(t.last().sent.filter((m) => m.type === "providerAction")).toHaveLength(1);
});

test("a file chosen in the system file picker uploads once the resumed Agent Pane has its snapshot", async () => {
  vi.stubGlobal("Blob", NodeBlob);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const picker = (open: boolean) => {
    visibility.mockReturnValue(open ? "hidden" : "visible");
    document.dispatchEvent(new Event("visibilitychange"));
    native(!open);
  };
  const t = setup();
  t.last().open();
  t.last().ready();
  picker(true);
  // The original Composer can start the upload before this client resumes.
  const upload = t.agent.uploadFile({
    fileName: "clip.mp4",
    mimeType: "video/mp4",
    blob: new Blob([new Uint8Array([1, 2, 3])]),
  });
  await vi.advanceTimersByTimeAsync(60_000);
  picker(false);
  t.last().open();
  await vi.advanceTimersByTimeAsync(0);
  expect(
    t
      .last()
      .sent.filter((m) => m.paneId === agentId)
      .map((m) => m.type),
  ).toEqual(["attach"]);
  t.last().ready();
  const sent = (type: string) =>
    vi.waitFor(() => {
      const message = t.last().sent.find((m) => m.type === type);
      if (!message) throw new Error(`Missing ${type}`);
      return message;
    });
  const receipt = (message: Record<string, unknown>) =>
    t.last().reply(agentId, {
      type: "commandReceipt",
      operationId: message.operationId,
      accepted: true,
      code: "accepted",
    });
  const start = await sent("uploadStart");
  receipt(start);
  receipt(await sent("uploadChunk"));
  const complete = await sent("uploadComplete");
  t.last().reply(agentId, {
    type: "attachmentReady",
    operationId: complete.operationId,
    attachment: start.attachment,
  });
  await expect(upload).resolves.toEqual(start.attachment);
  vi.unstubAllGlobals();
});

test.each(["native-first", "visibility-first"])(
  "resume waits for visibility and native activity once, not for the network (%s)",
  (order) => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const changed = vi.fn();
    const activity = watchConnectionActivity(changed);
    cleanup.push(activity.dispose);
    native(false);
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    // A stale offline report is only a hint and cannot hold the resume.
    window.dispatchEvent(new Event("offline"));
    if (order === "native-first") native(true);
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    if (order === "visibility-first") native(true);
    window.dispatchEvent(new Event("focus"));
    native(true);
    expect(changed.mock.calls).toEqual([
      [false, "lifecycle"],
      [false, "network"],
      [true, "lifecycle"],
    ]);
    window.dispatchEvent(new Event("online"));
    expect(changed.mock.calls.at(-1)).toEqual([true, "network"]);
  },
);

test("ordinary browser background tabs keep their connections", () => {
  platform.android = false;
  const changed = vi.fn();
  const activity = watchConnectionActivity(changed);
  cleanup.push(activity.dispose);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  native(false);
  expect(activity.active).toBe(true);
  expect(changed).not.toHaveBeenCalled();
});
