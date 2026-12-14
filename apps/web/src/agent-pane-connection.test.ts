// @vitest-environment jsdom
import { Blob as NodeBlob } from "node:buffer";
import { createHash } from "node:crypto";
import { createPaneModel, type PaneLink, type PaneModel } from "@stoa/agent-core/pane-model";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { deferDirectAgent } from "./agent-direct";
import { AgentCommandRejected } from "./agent-message-receipt";
import { AgentPaneConnection } from "./agent-pane-connection";
import { AGENT_CONNECT_TIMEOUT_MS, type AgentSocket } from "./agent-relay";
import type { AgentRuntimeSnapshot } from "./generated/v3-agent-daemon-message.schema";
import { RECONNECT_STEADY_MS } from "./reconnect-backoff";
import { setTelemetrySink, type TelemetryRecord } from "./telemetry";

const openPreview = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => "blob:opened-preview"));
vi.mock("./e2e/preview", async (original) => ({
  ...(await original<typeof import("./e2e/preview")>()),
  openPreviewImage: openPreview,
}));

vi.mock("./versions", async (original) => ({
  ...(await original<typeof import("./versions")>()),
  lastReadHostUpdateNote: (daemonId: string) =>
    daemonId === "daemon" ? "Host의 Stoa를 업데이트하는 중입니다(0.2.315 → 0.2.316)." : null,
}));

vi.mock("./agent-direct", () => ({
  openAgentSocket: () => {
    throw new Error("Tests connect through connectSocket");
  },
  deferDirectAgent: vi.fn(),
}));

type Sent = Record<string, unknown> & { operationId?: string };

/** A Pane socket as the relay pool hands it out: it sends only while open, only for its own
 * attachment, and reports close once. */
class Socket extends EventTarget {
  readyState = 0;
  route: "shared" | "loopback" = "shared";
  sent: Sent[] = [];
  constructor(readonly attachmentId: string) {
    super();
  }
  send(text: string) {
    if (this.readyState !== 1) return;
    const message = JSON.parse(text) as Sent;
    if (message.paneId !== "pane" || message.attachmentId !== this.attachmentId)
      throw new Error("Agent message belongs to a different attachment");
    this.sent.push(message);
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
  receive(value: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) }));
  }
}

const connections: AgentPaneConnection[] = [];
const models: PaneModel[] = [];
const recorded: TelemetryRecord[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  recorded.length = 0;
  setTelemetrySink((record) => recorded.push(record));
  vi.mocked(deferDirectAgent).mockClear();
});
afterEach(async () => {
  for (const connection of connections) connection.close();
  connections.length = 0;
  for (const model of models.splice(0)) model.dispose();
  setTelemetrySink(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function setup() {
  const sockets: Socket[] = [];
  const log: string[] = [];
  const model = createPaneModel("stoa:pane");
  models.push(model);
  /** Every change the connection wrote into the Pane's model, in order. */
  const changes: Partial<PaneLink>[] = [];
  const conversation = {
    snapshot: vi.fn(() => log.push("snapshot")),
    event: vi.fn(),
    setConnected: vi.fn((open: boolean) => log.push(`client:${open}`)),
    model: {
      ...model,
      setLink(change: Partial<PaneLink>) {
        changes.push(change);
        model.setLink(change);
      },
    },
  };
  const link = () => model.link.peek();
  const states = () => changes.flatMap((change) => (change.state ? [change.state] : []));
  const options = {
    paneId: "pane",
    daemonId: "daemon",
    provider: "codex",
    conversation,
    mountedAt: performance.now(),
    connectSocket: (paneId: string, attachmentId: string, daemonId?: string) => {
      expect([paneId, daemonId]).toEqual(["pane", "daemon"]);
      const socket = new Socket(attachmentId);
      sockets.push(socket);
      return socket as unknown as AgentSocket;
    },
    connected: vi.fn((ready: boolean) => log.push(`ready:${ready}`)),
    notify: vi.fn(),
    opened: vi.fn(),
  };
  const connection = new AgentPaneConnection(options);
  connections.push(connection);
  connection.start();
  return { connection, sockets, options, conversation, log, link, states };
}

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Missing Agent connection fixture");
  return value;
}

function snapshot(
  fields: Partial<AgentRuntimeSnapshot> = {},
  transfer: { transferId?: string; chunkIndex?: number; chunkCount?: number } = {},
) {
  return {
    type: "snapshot",
    paneId: "pane",
    attachmentId: "attachment",
    transferId: crypto.randomUUID(),
    chunkIndex: 0,
    chunkCount: 1,
    ...transfer,
    snapshot: {
      streamEpoch: "epoch",
      runtimeSequence: 1,
      state: "idle",
      items: [],
      historyComplete: true,
      metadata: { provider: "codex", cwd: "/work" },
      providerState: { provider: "state" },
      ...fields,
    },
  };
}

function turnState(runtimeSequence: number, state: string, streamEpoch = "epoch") {
  return { type: "turnState", paneId: "pane", streamEpoch, runtimeSequence, state };
}

function receipt(request: Sent, accepted = true, code = "accepted") {
  return {
    type: "commandReceipt",
    paneId: "pane",
    operationId: request.operationId,
    accepted,
    code,
  };
}

function isSend(message: Sent) {
  return (
    message.type === "providerAction" && (message.action as { method?: string }).method === "send"
  );
}

function ready(socket: Socket, fields: Partial<AgentRuntimeSnapshot> = {}) {
  socket.open();
  socket.receive(snapshot(fields));
}

/** Waits for work that only microtasks advance, such as reading an upload's bytes. */
async function until<T>(read: () => T | undefined): Promise<T> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const value = read();
    if (value !== undefined) return value;
    await Promise.resolve();
  }
  throw new Error("The Agent connection did not reach the expected step");
}

/** Attaches before the rejection happens, so it is never reported as unhandled. */
function rejectedWith(promise: Promise<unknown>, code: string) {
  return Promise.all([
    expect(promise).rejects.toBeInstanceOf(AgentCommandRejected),
    expect(promise).rejects.toThrow(code),
  ]);
}

interface TelemetryEvent {
  name: string;
  durationMs?: number;
  values?: Record<string, number>;
  tags: Record<string, string>;
}
async function telemetryEvents() {
  return recorded.map((record) => ({ ...record, tags: record.tags ?? {} }) as TelemetryEvent);
}

test("attaches on open and reports reachability only after the authoritative snapshot", () => {
  const { sockets, conversation, log, link } = setup();
  const ws = required(sockets[0]);
  expect(ws.sent).toEqual([]);
  ws.open();
  expect(ws.sent).toEqual([
    {
      type: "attach",
      paneId: "pane",
      attachmentId: ws.attachmentId,
      streamEpoch: null,
      afterSequence: 0,
    },
  ]);
  // The Server can broadcast live events before the Daemon answers attach.
  ws.receive(turnState(3, "running"));
  expect(log).toEqual(["client:true"]);
  expect(link()).toMatchObject({ open: true, ready: false, everReady: false });
  ws.receive(snapshot({ runtimeSequence: 4, state: "running" }));
  expect(log).toEqual(["client:true", "snapshot", "ready:true"]);
  expect(link()).toEqual({
    open: true,
    ready: true,
    everReady: true,
    state: "running",
    metadata: { provider: "codex", cwd: "/work" },
    error: null,
    errorCode: null,
  });
  expect(conversation.snapshot).toHaveBeenCalledWith({ provider: "state" });
  expect(ws.readyState).toBe(1);
});

test("reattaches before the conversation can send an automatic request", () => {
  const { connection, sockets, conversation, log } = setup();
  const first = required(sockets[0]);
  ready(first, { state: "running" });
  first.close();
  vi.advanceTimersByTime(500);

  conversation.setConnected.mockImplementation((open) => {
    if (open) {
      void connection
        .call("protocol", [{ type: "get_providers_snapshot_request" }])
        .catch(() => {});
    }
    return log.push(`client:${open}`);
  });
  const reopened = required(sockets[1]);
  reopened.open();
  expect(reopened.sent.map((message) => message.type)).toEqual(["attach", "providerAction"]);
});

test("advances the runtime stream through every event and reattaches from its position after a gap", async () => {
  const { sockets, conversation, options, link } = setup();
  const first = required(sockets[0]);
  ready(first, { runtimeSequence: 4, state: "running" });
  const envelope = { event: { type: "timeline" } };
  first.receive({
    type: "provider",
    paneId: "pane",
    streamEpoch: "epoch",
    runtimeSequence: 5,
    envelope,
  });
  // A Daemon event type this client does not read still holds a stream position.
  first.receive({
    type: "laterDaemonEvent",
    paneId: "pane",
    streamEpoch: "epoch",
    runtimeSequence: 6,
  });
  first.receive({
    type: "runtimeMetadataUpdated",
    paneId: "pane",
    streamEpoch: "epoch",
    runtimeSequence: 7,
    metadata: { provider: "codex", cwd: "/next" },
  });
  first.receive(turnState(8, "completed"));
  expect(conversation.event).toHaveBeenCalledWith(envelope);
  expect(link().metadata).toEqual({ provider: "codex", cwd: "/next" });
  expect(link().state).toBe("completed");
  expect(first.readyState).toBe(1);

  first.receive(turnState(10, "running"));
  expect(first.readyState).toBe(3);
  expect(link().state).toBe("recovering");
  expect(options.connected).toHaveBeenLastCalledWith(false);
  vi.advanceTimersByTime(500);
  const second = required(sockets[1]);
  second.open();
  expect(second.sent[0]).toMatchObject({ type: "attach", streamEpoch: "epoch", afterSequence: 8 });
  expect(second.attachmentId).not.toBe(first.attachmentId);
  const gaps = (await telemetryEvents()).filter((event) => event.name === "agent.stream_gap");
  expect(gaps).toHaveLength(1);
  expect(gaps[0]).toMatchObject({
    values: { expected: 9, received: 10 },
    tags: { type: "turnState", epochChanged: "false" },
  });
});

test("guards the initial response and each snapshot chunk with their deadlines", async () => {
  const { sockets, conversation } = setup();
  const silent = required(sockets[0]);
  silent.open();
  vi.advanceTimersByTime(AGENT_CONNECT_TIMEOUT_MS - 1);
  expect(silent.readyState).toBe(1);
  vi.advanceTimersByTime(1);
  expect(silent.readyState).toBe(3);

  vi.advanceTimersByTime(500);
  const stalled = required(sockets[1]);
  stalled.open();
  stalled.receive(snapshot({}, { chunkIndex: 0, chunkCount: 2 }));
  vi.advanceTimersByTime(9_999);
  expect(stalled.readyState).toBe(1);
  vi.advanceTimersByTime(1);
  expect(stalled.readyState).toBe(3);

  vi.advanceTimersByTime(1_000);
  const chunked = required(sockets[2]);
  const transferId = crypto.randomUUID();
  const item = (index: number) => ({
    id: `item-${index}`,
    turnId: "turn",
    kind: "userMessage" as const,
    status: "completed" as const,
    text: `Chunk ${index}`,
  });
  chunked.open();
  vi.advanceTimersByTime(9_000);
  chunked.receive(snapshot({ items: [item(0)] }, { transferId, chunkIndex: 0, chunkCount: 2 }));
  vi.advanceTimersByTime(9_000);
  chunked.receive(snapshot({ items: [item(1)] }, { transferId, chunkIndex: 1, chunkCount: 2 }));
  vi.advanceTimersByTime(60_000);
  expect(chunked.readyState).toBe(1);
  expect(sockets).toHaveLength(3);
  expect(conversation.snapshot).toHaveBeenCalledTimes(1);

  const events = await telemetryEvents();
  expect(
    events.filter((event) => event.name === "agent.attach_timeout").map((event) => event.tags),
  ).toEqual([
    expect.objectContaining({ type: "response", trace: silent.attachmentId }),
    expect.objectContaining({ type: "transfer", trace: stalled.attachmentId }),
  ]);
  expect(events.find((event) => event.name === "agent.transfer")).toMatchObject({
    durationMs: 9_000,
    values: { chunks: 2, items: 2 },
  });
});

test("an error answer to attach ends the wait, resets the backoff and keeps the channel", () => {
  const { sockets, link } = setup();
  required(sockets[0]).close();
  vi.advanceTimersByTime(500);
  const ws = required(sockets[1]);
  ws.open();
  ws.receive({
    type: "error",
    paneId: "pane",
    attachmentId: null,
    code: "agent_resume_failed",
    message: "이 Host에서 이 패널의 에이전트를 찾지 못했습니다.",
  });
  expect(link().state).toBe("unavailable");
  expect(link().error).toBe("이 Host에서 이 패널의 에이전트를 찾지 못했습니다.");
  vi.advanceTimersByTime(60_000);
  expect(ws.readyState).toBe(1);
  expect(sockets).toHaveLength(2);
  // Without the answer the next retry would wait 1 s.
  ws.close();
  vi.advanceTimersByTime(500);
  expect(sockets).toHaveLength(3);
});

test("ignores the refused state's own broadcasts after an attach error and reattaches once ready", async () => {
  const { sockets, link } = setup();
  const ws = required(sockets[0]);
  ws.open();
  ws.receive({
    type: "error",
    paneId: "pane",
    attachmentId: ws.attachmentId,
    code: "agent_host_update_required",
    message: "Agent Host 업데이트가 필요합니다.",
  });
  expect(link().state).toBe("unavailable");
  expect(link().error).toBe("Agent Host 업데이트가 필요합니다.");
  // Repeated status or metadata broadcasts before a baseline snapshot must not trigger a
  // stream_gap disconnect loop.
  ws.receive({
    type: "statusSnapshot",
    paneId: "pane",
    streamEpoch: "other-epoch",
    runtimeSequence: 4141,
    state: "unavailable",
    backgroundTasks: [],
  });
  ws.receive({
    type: "runtimeMetadataUpdated",
    paneId: "pane",
    streamEpoch: "other-epoch",
    runtimeSequence: 4142,
    metadata: { provider: "codex", blockedReason: "Agent Host 업데이트가 필요합니다." },
  });
  vi.advanceTimersByTime(10_000);
  expect(ws.readyState).toBe(1);
  expect(sockets).toHaveLength(1);
  expect((await telemetryEvents()).filter((event) => event.name === "agent.stream_gap")).toEqual(
    [],
  );
  // Once the Host replaces the session and reports a ready state, reattach immediately.
  ws.receive({
    type: "statusSnapshot",
    paneId: "pane",
    streamEpoch: "recovered-epoch",
    runtimeSequence: 1,
    state: "idle",
    backgroundTasks: [],
  });
  expect(ws.readyState).toBe(3);
  vi.advanceTimersByTime(0);
  expect(sockets).toHaveLength(2);
  const recovered = required(sockets[1]);
  ready(recovered, { streamEpoch: "recovered-epoch", runtimeSequence: 1, state: "idle" });
  expect(link().error).toBe(null);
});

test("reattaches when a recovery the attach was refused for ends unavailable", () => {
  const { sockets, link } = setup();
  const ws = required(sockets[0]);
  ws.open();
  ws.receive({
    type: "error",
    paneId: "pane",
    attachmentId: ws.attachmentId,
    code: "agent_recovering",
    message: "에이전트 세션에 다시 연결하는 중입니다. 잠시 후 다시 시도하세요.",
  });
  expect(link().state).toBe("unavailable");
  ws.receive({
    type: "statusSnapshot",
    paneId: "pane",
    streamEpoch: "epoch",
    runtimeSequence: 7,
    state: "unavailable",
    backgroundTasks: [],
  });
  expect(ws.readyState).toBe(3);
  vi.advanceTimersByTime(0);
  expect(sockets).toHaveLength(2);
  const retried = required(sockets[1]);
  retried.open();
  retried.receive({
    type: "error",
    paneId: "pane",
    attachmentId: retried.attachmentId,
    code: "agent_host_update_required",
    message: "Agent Host 업데이트가 필요합니다.",
  });
  expect(link().error).toBe("Agent Host 업데이트가 필요합니다.");
  expect(link().errorCode).toBe("agent_host_update_required");
});

test("keeps the first interval, then backs off to 10 s, resets after a snapshot and retries a loopback route at once", () => {
  const { sockets } = setup();
  const steady = Array<number>(RECONNECT_STEADY_MS / 500).fill(500);
  const delays = [...steady, 1_000, 2_000, 4_000, 8_000, 10_000, 10_000];
  for (const delay of delays) {
    const count = sockets.length;
    required(sockets.at(-1)).close();
    vi.advanceTimersByTime(delay - 1);
    expect(sockets).toHaveLength(count);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(count + 1);
  }
  ready(required(sockets.at(-1)));
  required(sockets.at(-1)).close();
  vi.advanceTimersByTime(499);
  expect(sockets).toHaveLength(delays.length + 1);
  vi.advanceTimersByTime(1);
  expect(sockets).toHaveLength(delays.length + 2);

  // A failed direct route defers it and retries through the relay without a backoff step.
  const loopback = required(sockets.at(-1));
  loopback.route = "loopback";
  loopback.close();
  expect(deferDirectAgent).toHaveBeenCalledWith("daemon");
  vi.advanceTimersByTime(0);
  expect(sockets).toHaveLength(delays.length + 3);
  required(sockets.at(-1)).close();
  vi.advanceTimersByTime(499);
  expect(sockets).toHaveLength(delays.length + 3);
  vi.advanceTimersByTime(1);
  expect(sockets).toHaveLength(delays.length + 4);
});

test("an Agent message waits for the snapshot and replays only its own operation after reconnect", async () => {
  const { connection, sockets, options, link } = setup();
  const first = required(sockets[0]);
  const args = [{ text: "hello" }, "message", "interrupt"];
  first.open();
  const send = connection.call("send", args);
  vi.advanceTimersByTime(AGENT_CONNECT_TIMEOUT_MS - 1_000);
  expect(first.sent.map((message) => message.type)).toEqual(["attach"]);
  first.receive(snapshot());
  const request = required(first.sent.find(isSend));
  expect(request).toMatchObject({
    action: { type: "provider", method: "send", args },
    attachmentId: first.attachmentId,
  });

  first.close();
  expect(link().state).toBe("recovering");
  vi.advanceTimersByTime(500);
  const second = required(sockets[1]);
  second.open();
  expect(second.sent.some(isSend)).toBe(false);
  second.receive(snapshot());
  const replay = required(second.sent.find(isSend));
  expect(replay.operationId).toBe(request.operationId);
  expect(replay.action).toEqual(request.action);
  expect(replay.attachmentId).toBe(second.attachmentId);
  second.receive(receipt(replay));
  await expect(send).resolves.toBeUndefined();

  // A send refused while the runtime recovers goes again when its state says recovery ended,
  // and not before.
  const afterRecovery = connection.call("send", args);
  const refused = required(second.sent.at(-1));
  second.receive(receipt(refused, false, "agent_recovering"));
  vi.advanceTimersByTime(600_000);
  second.receive(turnState(2, "recovering"));
  expect(second.sent.filter(isSend)).toHaveLength(2);
  second.receive(turnState(3, "idle"));
  expect(second.sent.filter(isSend)).toHaveLength(3);
  const resent = required(second.sent.at(-1));
  expect(resent.operationId).toBe(refused.operationId);
  second.receive(receipt(resent));
  await expect(afterRecovery).resolves.toBeUndefined();

  // A recovery that ends unusable answers too: the Host's final refusal reaches the person.
  const unusable = rejectedWith(connection.call("send", args), "이 대화의 기록을 읽지 못해");
  const waiting = required(second.sent.at(-1));
  second.receive(receipt(waiting, false, "agent_recovering"));
  second.receive(turnState(4, "unavailable"));
  const asked = required(second.sent.at(-1));
  expect(asked.operationId).toBe(waiting.operationId);
  expect(second.sent.filter(isSend)).toHaveLength(5);
  second.receive(receipt(asked, false, "agent_history_unavailable"));
  await unusable;

  // The report that recovery ended can come before the refusal of a send made earlier.
  const reordered = connection.call("send", args);
  const early = required(second.sent.at(-1));
  second.receive(turnState(5, "idle"));
  second.receive(receipt(early, false, "agent_recovering"));
  const again = required(second.sent.at(-1));
  expect(again.operationId).toBe(early.operationId);
  expect(second.sent.filter(isSend)).toHaveLength(7);
  second.receive(receipt(again));
  await expect(reordered).resolves.toBeUndefined();

  // A rejected send is the composer's to report; it restores the draft itself.
  const rejected = rejectedWith(connection.call("send", args), "provider unavailable");
  second.receive(receipt(required(second.sent.at(-1)), false, "provider unavailable"));
  await rejected;
  expect(options.notify).not.toHaveBeenCalled();
});

test("other commands settle with the channel: without a socket, on receipts, on timeout and on loss", async () => {
  const { connection, sockets, options } = setup();
  await expect(connection.call("protocol", [{}])).rejects.toThrow(
    "Host 연결을 기다린 뒤 다시 시도해주세요.",
  );
  const ws = required(sockets[0]);
  ready(ws);

  const read = connection.call("protocol", [{ type: "request" }]);
  const request = required(ws.sent.at(-1));
  expect(request).toMatchObject({ type: "providerAction", action: { method: "protocol" } });
  ws.receive({
    type: "providerActionResult",
    paneId: "pane",
    attachmentId: ws.attachmentId,
    operationId: request.operationId,
    result: { type: "provider", value: { messages: [] } },
  });
  ws.receive(receipt(request));
  await expect(read).resolves.toEqual({ messages: [] });

  const rejected = rejectedWith(connection.call("protocol", []), "conflict");
  ws.receive(receipt(required(ws.sent.at(-1)), false, "conflict"));
  await rejected;
  expect(options.notify).toHaveBeenCalledWith("conflict");

  const unanswered = connection.call("protocol", []);
  ws.receive(receipt(required(ws.sent.at(-1))));
  await expect(unanswered).rejects.toThrow("잘못된 대화 응답");

  const late = connection.call("protocol", []);
  const timedOut = expect(late).rejects.toThrow("요청 시간이 초과되었습니다.");
  vi.advanceTimersByTime(15_000);
  await timedOut;

  const lost = connection.openSubagent("subagent");
  expect(ws.sent.at(-1)).toMatchObject({ type: "openSubagent", subagentId: "subagent" });
  const disconnected = expect(lost).rejects.toThrow("Host 연결이 끊겼습니다. 초안은 보존했습니다.");
  ws.close();
  await disconnected;

  const sequences = ws.sent.slice(1).map((message) => message.sequence);
  expect(sequences).toEqual([1, 2, 3, 4, 5]);
  const results = (await telemetryEvents())
    .filter((event) => event.name === "agent.command_receipt")
    .map((event) => event.tags.result);
  // A lost channel is not the Host's rejection.
  expect(results).toEqual(["failed", "accepted", "rejected", "accepted", "failed", "failed"]);
});

// Stoa: an image a user message sent is read from the agent's record (patch 0037).
test("reads a sent image through a download session the Host opens from the agent's record", async () => {
  const { connection, sockets } = setup();
  const ws = required(sockets[0]);
  ready(ws);
  const image = { messageId: "message-1", index: 0 };
  const url = connection.attachmentUrl(image);
  // One session serves the image for this connection.
  expect(connection.attachmentUrl({ ...image })).toBe(url);
  const request = required(ws.sent.at(-1));
  expect(request).toMatchObject({
    type: "providerAction",
    action: { type: "provider", method: "attachmentDownload", args: [image, true] },
  });
  ws.receive({
    type: "providerActionResult",
    paneId: "pane",
    attachmentId: ws.attachmentId,
    operationId: request.operationId,
    result: {
      type: "provider",
      value: {
        sessionId: "session 1",
        fileName: "image-1.png",
        size: 3,
        previewKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        mimeType: "image/png",
      },
    },
  });
  ws.receive(receipt(request));
  await expect(url).resolves.toBe("blob:opened-preview");
  expect(openPreview).toHaveBeenCalledWith(
    `${window.location.origin}/api/daemons/daemon/downloads/session%201`,
    expect.objectContaining({ mimeType: "image/png", size: 3 }),
  );

  // Sessions end with the Daemon connection; the next one opens a new session.
  ws.close();
  await vi.advanceTimersByTimeAsync(10_000);
  const next = required(sockets[1]);
  ready(next);
  void connection.attachmentUrl(image).catch(() => {});
  expect(next.sent.at(-1)).toMatchObject({ action: { method: "attachmentDownload" } });
});

test("a request the Host does not know says how the Host's Stoa stands", async () => {
  const { connection, sockets, options } = setup();
  const ws = required(sockets[0]);
  ready(ws);
  const report = { info: vi.fn(), error: vi.fn() };
  const download = connection.downloadPath({ cwd: "/work", path: "clip.mp4", report });
  const request = required(ws.sent.at(-1));
  expect(request).toMatchObject({
    action: { method: "downloadFile", args: [{ cwd: "/work", path: "clip.mp4" }] },
  });
  ws.receive({
    ...receipt(request, false, "This Host doesn't support downloadFile requests"),
    refusal: "unsupportedRequest",
  });
  const refusal =
    "This Host doesn't support downloadFile requests. Host의 Stoa를 업데이트하는 중입니다(0.2.315 → 0.2.316).";
  await rejectedWith(download, refusal);
  expect(options.notify).toHaveBeenCalledWith(refusal);
  // Other refusals are shown as they are.
  const fork = connection.forkAgent({ boundary: {}, placement: "beside" });
  const forkRequest = required(ws.sent.at(-1));
  ws.receive(receipt(forkRequest, false, "agent_recovering"));
  await rejectedWith(fork, "에이전트 세션에 다시 연결하는 중입니다");
});

test("rejected attachment downloads reject inline without popping a Pane toast and retry later", async () => {
  const { connection, sockets, options } = setup();
  const ws = required(sockets[0]);
  ready(ws);
  const image = { messageId: "message-missing", index: 0 };

  const failed = rejectedWith(
    connection.attachmentUrl(image),
    "Antigravity가 보낸 이미지를 찾을 수 없습니다.",
  );
  const firstRequest = required(ws.sent.at(-1));
  ws.receive(receipt(firstRequest, false, "Antigravity가 보낸 이미지를 찾을 수 없습니다."));
  await failed;
  expect(options.notify).not.toHaveBeenCalled();

  // Failed downloads are not stuck in the cache, so a later attempt can succeed.
  const retry = connection.attachmentUrl(image);
  const secondRequest = required(ws.sent.at(-1));
  expect(secondRequest.operationId).not.toBe(firstRequest.operationId);
  ws.receive({
    type: "providerActionResult",
    paneId: "pane",
    attachmentId: ws.attachmentId,
    operationId: secondRequest.operationId,
    result: {
      type: "provider",
      value: {
        sessionId: "session-2",
        fileName: "image-1.png",
        size: 3,
        previewKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        mimeType: "image/png",
      },
    },
  });
  ws.receive(receipt(secondRequest));
  await expect(retry).resolves.toBe("blob:opened-preview");
  expect(options.notify).not.toHaveBeenCalled();
});

test("uploads in 64 KiB chunks, with overlapping receipts, and resolves with the ready attachment", async () => {
  vi.stubGlobal("Blob", NodeBlob);
  const { connection, sockets } = setup();
  const ws = required(sockets[0]);
  ready(ws);
  const bytes = new Uint8Array(70 * 1024).fill(42);
  const upload = connection.uploadFile({
    fileName: "보고서.xlsx".normalize("NFD"),
    mimeType: "",
    blob: new Blob([bytes]),
  });
  const start = await until(() => ws.sent.find((message) => message.type === "uploadStart"));
  const attachment = start.attachment as { id: string };
  expect(attachment).toEqual({
    id: expect.any(String),
    name: "보고서.xlsx",
    mime: "application/octet-stream",
    size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  expect(ws.sent.some((message) => message.type === "uploadChunk")).toBe(false);

  ws.receive(receipt(start));
  const first = await until(() => ws.sent.find((message) => message.type === "uploadChunk"));
  expect(first).toMatchObject({
    uploadAttemptId: start.uploadAttemptId,
    fileId: attachment.id,
    offset: 0,
  });
  expect(atob(String(first.data))).toHaveLength(64 * 1024);
  const second = await until(() => ws.sent.filter((message) => message.type === "uploadChunk")[1]);
  ws.receive(receipt(first));
  expect(second.offset).toBe(64 * 1024);
  expect(atob(String(second.data))).toHaveLength(6 * 1024);
  expect(ws.sent.some((message) => message.type === "uploadComplete")).toBe(false);
  ws.receive(receipt(second));
  const complete = await until(() => ws.sent.find((message) => message.type === "uploadComplete"));
  expect(complete).toMatchObject({ uploadAttemptId: start.uploadAttemptId, fileId: attachment.id });
  ws.receive({
    type: "attachmentReady",
    paneId: "pane",
    attachmentId: ws.attachmentId,
    operationId: complete.operationId,
    attachment,
  });
  await expect(upload).resolves.toEqual(attachment);
});

test("an upload stops at a step the Host rejects and at a cancel", async () => {
  vi.stubGlobal("Blob", NodeBlob);
  const { connection, sockets, options } = setup();
  const ws = required(sockets[0]);
  ready(ws);
  const file = {
    fileName: "notes.txt",
    mimeType: "text/plain",
    blob: new Blob([new Uint8Array(10)]),
  };
  const sentAfter = (mark: number, type: string) => () =>
    ws.sent.slice(mark).find((message) => message.type === type);

  const rejected = rejectedWith(connection.uploadFile(file), "upload failure");
  ws.receive(receipt(await until(sentAfter(0, "uploadStart"))));
  const chunk = await until(sentAfter(0, "uploadChunk"));
  let mark = ws.sent.length;
  ws.receive(receipt(chunk, false, "upload failure"));
  await rejected;
  expect(ws.sent).toHaveLength(mark);
  expect(options.notify).toHaveBeenCalledWith("upload failure");

  const controller = new AbortController();
  const cancelled = rejectedWith(
    connection.uploadFile({ ...file, signal: controller.signal }),
    "cancelled by user",
  );
  await until(sentAfter(mark, "uploadStart"));
  controller.abort(new Error("cancelled by user"));
  await cancelled;

  mark = ws.sent.length;
  const refused = expect(connection.uploadFile(file)).rejects.toThrow("attachment refused");
  ws.receive(receipt(await until(sentAfter(mark, "uploadStart"))));
  ws.receive(receipt(await until(sentAfter(mark, "uploadChunk"))));
  const complete = await until(sentAfter(mark, "uploadComplete"));
  ws.receive(receipt(complete, false, "attachment refused"));
  await refused;
  expect(options.notify).toHaveBeenLastCalledWith("attachment refused");
  expect(ws.sent.filter((message) => message.type === "uploadStart")).toHaveLength(3);
});

/** Answers one upload attempt on `ws` up to its completion, which the caller settles. */
async function answerUploadSteps(ws: Socket) {
  const mark = ws.sent.length;
  const next = (type: string) => () => ws.sent.slice(mark).find((message) => message.type === type);
  const start = await until(next("uploadStart"));
  ws.receive(receipt(start));
  const chunk = await until(next("uploadChunk"));
  ws.receive(receipt(chunk));
  const complete = await until(next("uploadComplete"));
  return { start, chunk, complete };
}

function attachmentReady(ws: Socket, complete: Sent, attachment: unknown) {
  ws.receive({
    type: "attachmentReady",
    paneId: "pane",
    attachmentId: ws.attachmentId,
    operationId: complete.operationId,
    attachment,
  });
}

test("an upload started while the Pane reconnects waits for the replacement snapshot", async () => {
  vi.stubGlobal("Blob", NodeBlob);
  const { connection, sockets } = setup();
  const first = required(sockets[0]);
  ready(first);
  // Android closes Pane channels while the system file picker is in front.
  first.close();
  const upload = connection.uploadFile({
    fileName: "clip.mp4",
    mimeType: "video/mp4",
    blob: new Blob([new Uint8Array(3)]),
  });
  await vi.advanceTimersByTimeAsync(500);
  const ws = required(sockets[1]);
  ws.open();
  await vi.advanceTimersByTimeAsync(0);
  expect(ws.sent.map((message) => message.type)).toEqual(["attach"]);
  ws.receive(snapshot());
  const { start, complete } = await answerUploadSteps(ws);
  attachmentReady(ws, complete, start.attachment);
  await expect(upload).resolves.toEqual(start.attachment);
});

test("a lost chunk receipt resumes at the Host's stored prefix without whole-file reads", async () => {
  vi.stubGlobal("Blob", NodeBlob);
  const { connection, sockets } = setup();
  const first = required(sockets[0]);
  ready(first);
  const blob = new Blob([new Uint8Array(64 * 1024), "tail"]);
  blob.arrayBuffer = async () => {
    throw new Error("whole-file read");
  };
  const progress = vi.fn();
  const upload = connection.uploadFile({
    fileName: "recording.m4a",
    mimeType: "audio/mp4",
    blob,
    progress,
  });
  const start = await until(() => first.sent.find((m) => m.type === "uploadStart"));
  first.receive(receipt(start));
  await until(() => first.sent.find((m) => m.type === "uploadChunk"));
  first.close();
  await vi.advanceTimersByTimeAsync(500);
  const ws = required(sockets[1]);
  ready(ws);
  const restart = await until(() => ws.sent.find((m) => m.type === "uploadStart"));
  expect(restart.uploadAttemptId).toBe(start.uploadAttemptId);
  ws.receive({ ...receipt(restart), uploadOffset: 64 * 1024 });
  const chunk = await until(() => ws.sent.find((m) => m.type === "uploadChunk"));
  expect(chunk.offset).toBe(64 * 1024);
  expect(atob(String(chunk.data))).toBe("tail");
  ws.receive(receipt(chunk));
  const complete = await until(() => ws.sent.find((m) => m.type === "uploadComplete"));
  attachmentReady(ws, complete, start.attachment);
  await expect(upload).resolves.toEqual(start.attachment);
  expect(progress).toHaveBeenLastCalledWith(blob.size);
});

test("a lost completion retries from zero when the Host has no staged prefix", async () => {
  vi.stubGlobal("Blob", NodeBlob);
  const { connection, sockets } = setup();
  const first = required(sockets[0]);
  ready(first);
  const upload = connection.uploadFile({
    fileName: "clip.mp4",
    mimeType: "video/mp4",
    blob: new Blob([new Uint8Array(3).fill(7)]),
  });
  const lost = await answerUploadSteps(first);
  // The Host may have stored the file already; its attachmentReady is lost with the channel.
  first.close();
  await vi.advanceTimersByTimeAsync(500);
  const ws = required(sockets[1]);
  ready(ws);
  const retry = await answerUploadSteps(ws);
  expect(retry.start.attachment).toEqual(lost.start.attachment);
  expect(retry.start.uploadAttemptId).toBe(lost.start.uploadAttemptId);
  expect(retry.chunk).toMatchObject({ uploadAttemptId: retry.start.uploadAttemptId, offset: 0 });
  expect(retry.chunk.data).toBe(lost.chunk.data);
  attachmentReady(ws, retry.complete, lost.start.attachment);
  await expect(upload).resolves.toEqual(lost.start.attachment);
});

test("an upload ends with its third lost channel, after 20 seconds without one, or with the Pane", async () => {
  vi.stubGlobal("Blob", NodeBlob);
  const { connection, sockets } = setup();
  const file = { fileName: "clip.mp4", mimeType: "video/mp4", blob: new Blob([new Uint8Array(3)]) };
  ready(required(sockets[0]));
  const lost = expect(connection.uploadFile(file)).rejects.toThrow(
    "Host 연결이 끊겼습니다. 초안은 보존했습니다.",
  );
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      await vi.advanceTimersByTimeAsync(500);
      ready(required(sockets[attempt]));
    }
    const ws = required(sockets[attempt]);
    await until(() => ws.sent.find((message) => message.type === "uploadStart"));
    ws.close();
  }
  await lost;
  await vi.advanceTimersByTimeAsync(500);
  const idle = required(sockets[3]);
  ready(idle);
  await vi.advanceTimersByTimeAsync(0);
  expect(idle.sent.map((message) => message.type)).toEqual(["attach"]);
  idle.close();
  await vi.advanceTimersByTimeAsync(500);

  // The replacement channel never opens.
  const expired = expect(connection.uploadFile(file)).rejects.toThrow(
    "Host에 연결되지 않아 파일을 올리지 못했습니다.",
  );
  await vi.advanceTimersByTimeAsync(20_000);
  await expired;

  const closed = expect(connection.uploadFile(file)).rejects.toThrow(
    "Host 연결이 끊겼습니다. 초안은 보존했습니다.",
  );
  await vi.advanceTimersByTimeAsync(0);
  connection.close();
  await closed;
});

test("close cancels a waiting send, ends the channel and never reconnects", async () => {
  const { connection, sockets, options, conversation, link, states } = setup();
  const ws = required(sockets[0]);
  ready(ws, { state: "running" });
  const send = connection.call("send", [{ text: "hello" }, "message", "interrupt"]);
  const cancelled = expect(send).rejects.toThrow(
    "메시지 접수 확인이 종료되었습니다. 초안은 보존했습니다.",
  );
  // Closing the Pane is not a stall, even when its running turn has been quiet.
  vi.advanceTimersByTime(10_000);
  connection.close();
  await cancelled;
  expect(ws.readyState).toBe(3);
  expect(options.connected).toHaveBeenLastCalledWith(false);
  expect(link().open).toBe(false);
  expect(conversation.setConnected).toHaveBeenLastCalledWith(false);
  expect(states()).not.toContain("recovering");
  vi.advanceTimersByTime(60_000);
  connection.start();
  expect(sockets).toHaveLength(1);
  const events = await telemetryEvents();
  const disconnects = events.filter((event) => event.name === "agent.socket_disconnect");
  expect(disconnects.map((event) => event.tags.intentional)).toEqual(["true"]);
  expect(events.filter((event) => event.name === "agent.stall")).toEqual([]);
});

test("a malformed event or a snapshot without provider state reports one error and reattaches", async () => {
  const { sockets, conversation, link } = setup();
  const first = required(sockets[0]);
  first.open();
  first.dispatchEvent(new MessageEvent("message", { data: "private invalid JSON" }));
  expect(link().error).toBe("에이전트 이벤트 형식이 올바르지 않습니다.");
  expect(first.readyState).toBe(3);

  vi.advanceTimersByTime(500);
  const second = required(sockets[1]);
  second.open();
  second.receive(snapshot({ providerState: undefined }));
  expect(link().error).toBe("에이전트 이벤트 형식이 올바르지 않습니다.");
  expect(second.readyState).toBe(3);
  expect(conversation.snapshot).not.toHaveBeenCalled();
  vi.advanceTimersByTime(500);
  expect(sockets).toHaveLength(3);

  const events = await telemetryEvents();
  expect(
    events.filter((event) => event.name === "agent.event_error").map((event) => event.tags.kind),
  ).toEqual(["SyntaxError", "Error"]);
  expect(JSON.stringify(events)).not.toContain("private");
});

test("ignores events for another Pane and everything from a retired socket", () => {
  const { sockets, conversation, options } = setup();
  const retired = required(sockets[0]);
  retired.open();
  retired.receive({ ...snapshot(), paneId: "other" });
  expect(conversation.snapshot).not.toHaveBeenCalled();
  retired.receive(snapshot());
  retired.close();
  vi.advanceTimersByTime(500);
  const current = required(sockets[1]);
  ready(current);
  const connectedCalls = options.connected.mock.calls.length;

  // A retired socket that still delivers cannot reach the conversation or the replacement.
  retired.readyState = 1;
  retired.receive(snapshot({ runtimeSequence: 9 }));
  retired.dispatchEvent(new Event("close"));
  expect(conversation.snapshot).toHaveBeenCalledTimes(2);
  expect(options.connected.mock.calls).toHaveLength(connectedCalls);
  vi.advanceTimersByTime(60_000);
  expect(current.readyState).toBe(1);
  expect(sockets).toHaveLength(2);
});

test("asks the Host for a native fork and settles on its receipt even past the default 15s timeout", async () => {
  vi.useFakeTimers();
  try {
    const { connection, sockets } = setup();
    const ws = required(sockets[0]);
    ready(ws);
    const fork = connection.forkAgent({
      boundary: { boundaryMessageId: "answer" },
      placement: "workspace",
    });
    const request = required(ws.sent.at(-1));
    expect(request).toMatchObject({
      type: "forkAgent",
      boundary: { boundaryMessageId: "answer" },
      placement: "workspace",
    });
    await vi.advanceTimersByTimeAsync(25_000);
    ws.receive(receipt(request));
    await expect(fork).resolves.toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

test("hands projection and fork Panes to the owner and marks only a failed resume unavailable", () => {
  const { sockets, options, link, states } = setup();
  const ws = required(sockets[0]);
  ready(ws);
  ws.receive({
    type: "projectionCreated",
    paneId: "pane",
    attachmentId: ws.attachmentId,
    operationId: "operation",
    projectionPaneId: "projection",
  });
  expect(options.opened).toHaveBeenCalledWith("projection");
  ws.receive({
    type: "forkCreated",
    paneId: "pane",
    attachmentId: ws.attachmentId,
    operationId: "fork-operation",
    forkPaneId: "fork",
  });
  expect(options.opened).toHaveBeenLastCalledWith("fork");
  ws.receive({
    type: "error",
    paneId: "pane",
    code: "provider_failed",
    message: "Provider failed",
  });
  expect(link().error).toBe("Provider failed");
  expect(states()).not.toContain("unavailable");
  ws.receive({
    type: "error",
    paneId: "pane",
    code: "agent_resume_failed",
    message: "이 Host에서 이 패널의 에이전트를 찾지 못했습니다.",
  });
  expect(link().state).toBe("unavailable");
  expect(ws.readyState).toBe(1);
});

test("records readiness once from mount, each attach by attachment, and recovery from the first loss", async () => {
  const { sockets } = setup();
  vi.advanceTimersByTime(250);
  const first = required(sockets[0]);
  first.open();
  vi.advanceTimersByTime(50);
  first.receive(snapshot());
  vi.advanceTimersByTime(16);
  first.close();
  vi.advanceTimersByTime(500);
  required(sockets[1]).close();
  vi.advanceTimersByTime(1_000);
  const second = required(sockets[2]);
  ready(second);

  const events = await telemetryEvents();
  const named = (name: string) => events.filter((event) => event.name === name);
  expect(named("agent.ready").map((event) => event.durationMs)).toEqual([300]);
  expect(named("agent.painted")).toHaveLength(1);
  expect(named("agent.attach").map((event) => [event.durationMs, event.tags.trace])).toEqual([
    [50, first.attachmentId],
    [0, second.attachmentId],
  ]);
  expect(named("agent.socket_recovered").map((event) => event.durationMs)).toEqual([1_500]);
});

test("times first activity from a send and reports a running turn that went quiet", async () => {
  const { connection, sockets } = setup();
  const first = required(sockets[0]);
  ready(first, { state: "running" });
  const send = connection.call("send", [{ text: "hello" }, "message", "steer"]);
  first.receive(receipt(required(first.sent.find(isSend))));
  await send;
  vi.advanceTimersByTime(250);
  first.receive(turnState(2, "running"));
  vi.advanceTimersByTime(10_000);
  first.receive(turnState(3, "completed"));
  // Quiet time outside a running turn is not a stall, up to an event or a disconnect.
  vi.advanceTimersByTime(30_000);
  first.receive(turnState(4, "completed"));
  vi.advanceTimersByTime(10_000);
  first.close();
  vi.advanceTimersByTime(500);
  const second = required(sockets[1]);
  ready(second, { state: "running" });
  second.receive(turnState(2, "running"));
  vi.advanceTimersByTime(12_000);
  second.close();

  const events = await telemetryEvents();
  expect(events.filter((event) => event.name === "agent.first_activity")).toEqual([
    expect.objectContaining({
      durationMs: 250,
      tags: expect.objectContaining({ type: "turnState" }),
    }),
  ]);
  expect(
    events
      .filter((event) => event.name === "agent.stall")
      .map((event) => [event.durationMs, event.tags.reason]),
  ).toEqual([
    [10_000, "ended"],
    [12_000, "disconnected"],
  ]);
});

test("resumes from the last assembled snapshot and requests a full one after an invalid delta", () => {
  const { sockets, conversation } = setup();
  const first = required(sockets[0]);
  first.open();
  const initial = snapshot({
    providerState: {
      timeline: { epoch: "a", rows: [{ seq: 1 }, { seq: 2 }] },
      settings: { active: "x" },
      removed: true,
    },
  });
  first.receive(initial);
  first.close();
  vi.advanceTimersByTime(500);
  const second = required(sockets[1]);
  second.open();
  expect(second.sent[0]?.snapshotBase).toBe(initial.transferId);
  const delta = snapshot({
    providerState: {
      stoaSnapshotDelta: {
        base: initial.transferId,
        reuse: ["settings"],
        state: { timeline: { epoch: "a", rows: [1, { seq: 3 }] } },
      },
    },
  });
  second.receive(delta);
  expect(conversation.snapshot).toHaveBeenLastCalledWith({
    settings: { active: "x" },
    timeline: { epoch: "a", rows: [{ seq: 2 }, { seq: 3 }] },
  });
  second.close();
  vi.advanceTimersByTime(500);
  const third = required(sockets[2]);
  third.open();
  expect(third.sent[0]?.snapshotBase).toBe(delta.transferId);
  third.receive(delta);
  expect(third.readyState).toBe(3);
  vi.advanceTimersByTime(1500);
  const fourth = required(sockets[3]);
  fourth.open();
  expect(fourth.sent[0]?.snapshotBase).toBeUndefined();
  fourth.receive(initial);
  expect(conversation.snapshot).toHaveBeenLastCalledWith(initial.snapshot.providerState);
});
