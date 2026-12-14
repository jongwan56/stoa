// @vitest-environment jsdom

import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { AgentChannelLost } from "./agent-message-receipt";
import type { AgentSocket } from "./agent-relay";
import { AgentWorkConnection } from "./agent-work-connection";
import { RECONNECT_STEADY_MS } from "./reconnect-backoff";
import { setTelemetrySink, type TelemetryRecord } from "./telemetry";

class Socket extends EventTarget {
  readyState = 0;
  route = "shared" as const;
  sent: Array<Record<string, unknown>> = [];
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
  receive(value: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) }));
  }
}
const connections: AgentWorkConnection[] = [];
function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Missing work connection fixture");
  return value;
}
const recorded: TelemetryRecord[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  recorded.length = 0;
  setTelemetrySink((record) => recorded.push(record));
});
afterEach(async () => {
  for (const connection of connections) connection.close();
  connections.length = 0;
  setTelemetrySink(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
function setup() {
  const sockets: Socket[] = [];
  const options = {
    paneId: "work-pane",
    provider: "codex",
    kind: "file" as const,
    connected: vi.fn(),
    message: vi.fn(),
    error: vi.fn(),
    replaced: vi.fn(),
    connectSocket: () => {
      const socket = new Socket();
      sockets.push(socket);
      return socket as unknown as AgentSocket;
    },
  };
  const connection = new AgentWorkConnection(options);
  connections.push(connection);
  connection.start();
  const ready = (socket: Socket) => {
    socket.open();
    const attachmentId = required(socket.sent[0]).attachmentId;
    socket.receive({
      type: "provider",
      paneId: "work-pane",
      streamEpoch: attachmentId,
      runtimeSequence: 0,
      envelope: { attachmentId, workspaceReady: true },
    });
    return attachmentId;
  };
  return { connection, sockets, options, ready };
}
test("work channels attach to their own Pane and assemble large original responses before resolving receipts", async () => {
  const { connection, sockets, options, ready } = setup();
  const ws = required(sockets[0]);
  const attachmentId = ready(ws);
  expect(ws.sent[0]).toMatchObject({
    type: "attach",
    paneId: "work-pane",
    afterSequence: 0,
    streamEpoch: null,
  });
  const promise = connection.call("protocol", [{ type: "file_explorer_request" }]);
  const operationId = required(ws.sent[1]).operationId;
  const value = {
    messages: [{ type: "file_explorer_response", payload: { text: "x".repeat(200000) } }],
  };
  const text = JSON.stringify(value),
    middle = Math.floor(text.length / 2);
  for (const [index, fragment] of [text.slice(0, middle), text.slice(middle)].entries())
    ws.receive({
      type: "providerActionResult",
      paneId: "work-pane",
      attachmentId,
      operationId,
      result: {
        type: "provider",
        value: { stoaTransfer: { id: "file", index, count: 2, text: fragment } },
      },
    });
  ws.receive({
    type: "commandReceipt",
    paneId: "work-pane",
    attachmentId,
    operationId,
    accepted: true,
    code: "",
  });
  expect(await promise).toEqual(value);
  expect(options.error).not.toHaveBeenCalled();
});

async function telemetryEvents() {
  return recorded.map((record) => ({ ...record, tags: record.tags ?? {} }));
}

test("work readiness is correlated once per attachment and only recovers after its own ready reply", async () => {
  const { sockets, ready } = setup();
  const first = required(sockets[0]);
  const firstId = ready(first);
  first.receive({
    type: "provider",
    paneId: "work-pane",
    envelope: { attachmentId: firstId, workspaceReady: true },
  });
  first.close();
  await vi.advanceTimersByTimeAsync(500);
  const second = required(sockets[1]);
  second.open();
  second.receive({
    type: "provider",
    paneId: "work-pane",
    envelope: { attachmentId: firstId, workspaceReady: true },
  });
  expect((await telemetryEvents()).filter((e) => e.name === "agent.socket_recovered")).toHaveLength(
    0,
  );
  const nextId = required(second.sent[0]).attachmentId;
  second.receive({
    type: "provider",
    paneId: "work-pane",
    envelope: { attachmentId: nextId, workspaceReady: true },
  });
  const events = await telemetryEvents();
  const attaches = events.filter((e) => e.name === "agent.attach");
  expect(attaches.map((e) => e.tags.trace)).toEqual([firstId, nextId]);
  expect(attaches[0]?.tags).toMatchObject({
    source: "work",
    kind: "file",
    provider: "codex",
    route: "shared",
  });
  expect(events.filter((e) => e.name === "agent.ready")).toHaveLength(1);
  expect(events.filter((e) => e.name === "agent.socket_recovered")).toHaveLength(1);
});

test("work telemetry distinguishes command outcomes without logging requests or remote error text", async () => {
  const { connection, sockets, ready } = setup();
  const ws = required(sockets[0]);
  const attachmentId = ready(ws);
  for (const accepted of [true, false]) {
    const promise = connection.call("protocol", [
      { path: "/private/file.txt", text: "private content" },
    ]);
    const settled = promise.catch(() => {});
    ws.receive({
      type: "commandReceipt",
      paneId: "work-pane",
      attachmentId,
      operationId: required(ws.sent.at(-1)).operationId,
      accepted,
      code: "private error detail",
    });
    await settled;
  }
  const controller = new AbortController();
  const cancelled = connection
    .command(
      { type: "providerAction", action: { type: "provider", method: "protocol", args: [] } },
      controller.signal,
    )
    .catch(() => {});
  controller.abort();
  await cancelled;
  const disconnected = connection.call("protocol", []).catch(() => {});
  ws.close();
  await disconnected;
  const events = await telemetryEvents();
  expect(
    events.filter((e) => e.name === "agent.command_receipt").map((e) => e.tags.result),
  ).toEqual(["accepted", "rejected", "cancelled", "disconnected"]);
  expect(events.every((e) => e.tags.trace === attachmentId)).toBe(true);
  expect(JSON.stringify(events)).not.toContain("private");
});

test("silent work requests record one timeout even when closing the channel rejects the request", async () => {
  const { connection, sockets, ready } = setup();
  required(sockets[0]).open();
  await vi.advanceTimersByTimeAsync(10500);
  const ws = required(sockets[1]);
  ready(ws);
  const pending = connection.call("protocol", []).catch(() => {});
  await vi.advanceTimersByTimeAsync(180000);
  await pending;
  const events = await telemetryEvents();
  expect(events.filter((e) => e.name === "agent.attach_timeout")).toHaveLength(1);
  expect(
    events.filter((e) => e.name === "agent.command_receipt").map((e) => e.tags.result),
  ).toEqual(["timeout"]);
});

test("remote and malformed responses keep the work Pane context and omit private error details", async () => {
  const { sockets, ready, options } = setup();
  const ws = required(sockets[0]);
  ready(ws);
  ws.receive({ type: "error", paneId: "work-pane", message: "private server error" });
  expect(options.error).toHaveBeenCalledWith("private server error");
  ws.dispatchEvent(new MessageEvent("message", { data: "private invalid JSON" }));
  const events = await telemetryEvents();
  expect(events.find((event) => event.name === "agent.error")?.tags).toMatchObject({
    source: "work",
    kind: "file",
    type: "remote",
  });
  expect(events.find((event) => event.name === "agent.event_error")?.tags).toMatchObject({
    source: "work",
    kind: "file",
    type: "SyntaxError",
    code: expect.any(String),
  });
  expect(JSON.stringify(events)).not.toContain("private");
});
test("an answer to the attach ends its wait: an agent's snapshot replaces the work Pane, an error attaches again", async () => {
  const { sockets, options } = setup();
  const refused = required(sockets[0]);
  refused.open();
  refused.receive({
    type: "error",
    paneId: "work-pane",
    attachmentId: required(refused.sent[0]).attachmentId,
    message: "not yet",
  });
  expect(options.error).toHaveBeenCalledWith("not yet");
  // The refusal ends the attempt at once; the next one follows the reconnect backoff.
  await vi.advanceTimersByTimeAsync(500);
  const first = required(sockets[1]);
  first.open();
  const attachmentId = required(first.sent[0]).attachmentId;
  first.receive({
    type: "snapshot",
    paneId: "work-pane",
    attachmentId,
    transferId: "transfer",
    // The first of many chunks: the rest of a large snapshot is not waited for.
    chunkIndex: 0,
    chunkCount: 40,
    snapshot: { streamEpoch: "epoch", runtimeSequence: 1, state: "idle", items: [] },
  });
  expect(options.replaced).toHaveBeenCalledOnce();
  expect(first.readyState).toBe(3);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(sockets).toHaveLength(2);
});
test("disconnect rejects pending writes without replay, ignores retired attachment events, and preserves the owner", async () => {
  const { connection, sockets, options, ready } = setup();
  const old = required(sockets[0]);
  const oldId = ready(old);
  const write = connection.call("createDraft", [{}]);
  const rejected = expect(write).rejects.toThrow("초안은 보존");
  old.close();
  await rejected;
  await vi.advanceTimersByTimeAsync(500);
  const next = required(sockets[1]);
  ready(next);
  old.receive({
    type: "provider",
    paneId: "work-pane",
    envelope: { attachmentId: oldId, workspaceMessage: { type: "stale" } },
  });
  expect(options.message).not.toHaveBeenCalled();
  expect(next.sent).toHaveLength(1);
  expect(options.connected.mock.calls.map((call) => call[0])).toEqual([true, false, true]);
});
test("failed work attachments keep the first interval, back off to 10 s, and a ready reply resets the delay", async () => {
  const { sockets, ready } = setup();
  const steady = Array<number>(RECONNECT_STEADY_MS / 500).fill(500);
  const delays = [...steady, 1000, 2000, 4000, 8000, 10000, 10000];
  for (const delay of delays) {
    const count = sockets.length;
    required(sockets.at(-1)).close();
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(sockets).toHaveLength(count);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(count + 1);
  }
  ready(required(sockets.at(-1)));
  required(sockets.at(-1)).close();
  await vi.advanceTimersByTimeAsync(500);
  expect(sockets).toHaveLength(delays.length + 2);
});
test("rejected and cancelled operations settle callers; silent attach reconnects", async () => {
  const { connection, sockets, ready, options } = setup();
  required(sockets[0]).open();
  await vi.advanceTimersByTimeAsync(10500);
  expect(options.error).toHaveBeenCalled();
  const ws = required(sockets[1]);
  const attachmentId = ready(ws);
  const rejected = connection.call("protocol", [{}]);
  const operationId = required(ws.sent[1]).operationId;
  ws.receive({
    type: "commandReceipt",
    paneId: "work-pane",
    attachmentId,
    operationId,
    accepted: false,
    code: "conflict",
  });
  await expect(rejected).rejects.toThrow("conflict");
  const signal = new AbortController();
  const cancelled = connection.command(
    { type: "providerAction", action: { type: "provider", method: "protocol", args: [] } },
    signal.signal,
  );
  signal.abort(new Error("cancelled"));
  await expect(cancelled).rejects.toThrow("cancelled");
});

test("uploads wait for the next ready reply; a lost channel is retryable and a closed Pane is not", async () => {
  const { connection, sockets, ready } = setup();
  const signal = new AbortController().signal;
  let resolved = false;
  const waiting = connection.whenReady(signal).then(() => {
    resolved = true;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(resolved).toBe(false);
  const first = required(sockets[0]);
  ready(first);
  await waiting;
  await expect(connection.whenReady(signal)).resolves.toBeUndefined();

  const chunk = connection.command(
    { type: "uploadChunk", uploadAttemptId: "attempt", fileId: "file", offset: 0, data: "AA==" },
    signal,
  );
  const lost = expect(chunk).rejects.toBeInstanceOf(AgentChannelLost);
  first.close();
  await lost;
  await expect(
    connection.command({ type: "uploadComplete", uploadAttemptId: "attempt", fileId: "file" }),
  ).rejects.toBeInstanceOf(AgentChannelLost);

  const closed = connection.whenReady(signal);
  const rejected = expect(closed).rejects.toThrow("패널을 닫았습니다.");
  connection.close();
  await rejected;
  await expect(closed).rejects.not.toBeInstanceOf(AgentChannelLost);
});
