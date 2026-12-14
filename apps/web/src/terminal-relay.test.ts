// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { setTelemetrySink, type TelemetryRecord } from "./telemetry";
import { decodeTerminalFrame, encodeTerminalFrame, TerminalFrameKind } from "./terminal-protocol";
import {
  TERMINAL_ATTACH_TIMEOUT_MS,
  TERMINAL_CONNECT_TIMEOUT_MS,
  TerminalRelayPool,
} from "./terminal-relay";

class Socket extends EventTarget {
  static instances: Socket[] = [];
  readyState = 0;
  binaryType = "blob";
  send = vi.fn();
  close = vi.fn(() => {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  });

  constructor(readonly url: string) {
    super();
    Socket.instances.push(this);
  }

  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }

  receive(frame: ArrayBuffer | string) {
    this.dispatchEvent(new MessageEvent("message", { data: frame }));
  }
}

const firstPane = "00000000-0000-7000-8000-000000000001";
const secondPane = "00000000-0000-7000-8000-000000000002";
const firstAttachment = "00000000-0000-7000-8000-000000000011";
const secondAttachment = "00000000-0000-7000-8000-000000000012";

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Missing test fixture");
  return value;
}

function pool() {
  return new TerminalRelayPool((url) => new Socket(url) as unknown as WebSocket);
}

afterEach(() => {
  setTelemetrySink(null);
  Socket.instances = [];
  vi.useRealTimers();
});

test("multiplexes Pane attachments over one warmed WebSocket", () => {
  const relay = pool();
  const releaseWarmth = relay.warm();
  const firstFrame = vi.fn();
  const secondFrame = vi.fn();
  const secondDisconnect = vi.fn();
  const first = relay.open({
    paneId: firstPane,
    attachmentId: firstAttachment,
    attachFrame: () =>
      encodeTerminalFrame({
        kind: TerminalFrameKind.attach,
        paneId: firstPane,
        attachmentId: firstAttachment,
      }),
    onOpen: vi.fn(),
    onFrame: firstFrame,
    onDisconnect: vi.fn(),
  });
  const second = relay.open({
    paneId: secondPane,
    attachmentId: secondAttachment,
    attachFrame: () =>
      encodeTerminalFrame({
        kind: TerminalFrameKind.attach,
        paneId: secondPane,
        attachmentId: secondAttachment,
      }),
    onOpen: vi.fn(),
    onFrame: secondFrame,
    onDisconnect: secondDisconnect,
  });

  expect(Socket.instances).toHaveLength(1);
  const socket = required(Socket.instances[0]);
  socket.open();
  expect(
    socket.send.mock.calls.map(([bytes]) => {
      const frame = decodeTerminalFrame(bytes);
      return [frame.kind, frame.paneId, frame.attachmentId];
    }),
  ).toEqual([
    [TerminalFrameKind.attach, firstPane, firstAttachment],
    [TerminalFrameKind.attach, secondPane, secondAttachment],
  ]);

  socket.receive(
    encodeTerminalFrame({
      kind: TerminalFrameKind.attached,
      paneId: firstPane,
      attachmentId: firstAttachment,
    }),
  );
  expect(firstFrame).toHaveBeenCalledTimes(1);
  expect(secondFrame).not.toHaveBeenCalled();
  socket.receive(
    JSON.stringify({ type: "close", paneId: secondPane, attachmentId: secondAttachment }),
  );
  expect(secondDisconnect).toHaveBeenCalledExactlyOnceWith(true);
  expect(first.ready()).toBe(true);
  expect(second.ready()).toBe(false);

  first.close();
  expect(JSON.parse(required(socket.send.mock.calls.at(-1))[0])).toEqual({
    type: "close",
    paneId: firstPane,
    attachmentId: firstAttachment,
  });
  expect(socket.close).not.toHaveBeenCalled();
  releaseWarmth();
  expect(socket.close).toHaveBeenCalledTimes(1);
  second.close();
  expect(socket.close).toHaveBeenCalledTimes(1);
});

test("reattaches every logical stream with its latest resume cursor after reconnect", () => {
  vi.useFakeTimers();
  const relay = pool();
  let sequence = 3;
  const disconnected = vi.fn();
  const stream = relay.open({
    paneId: firstPane,
    attachmentId: firstAttachment,
    attachFrame: () =>
      encodeTerminalFrame({
        kind: TerminalFrameKind.attach,
        paneId: firstPane,
        attachmentId: firstAttachment,
        sequence,
      }),
    onOpen: vi.fn(),
    onFrame: vi.fn(),
    onDisconnect: disconnected,
  });
  required(Socket.instances[0]).open();
  sequence = 9;
  required(Socket.instances[0]).close();
  expect(disconnected).toHaveBeenCalledTimes(1);

  vi.advanceTimersByTime(500);
  expect(Socket.instances).toHaveLength(2);
  const replacement = required(Socket.instances[1]);
  replacement.open();
  expect(decodeTerminalFrame(required(replacement.send.mock.calls[0])[0]).sequence).toBe(9);

  stream.close();
  relay.dispose();
});

test("a routed frame delivers once when its handler replaces the same attachment", () => {
  const relay = pool();
  const releaseWarmth = relay.warm();
  let stream: ReturnType<TerminalRelayPool["open"]>;
  const onFrame = vi.fn(() => {
    // Bound the old implementation's live Map iteration so a regression fails instead of hangs.
    if (onFrame.mock.calls.length >= 8) return;
    stream.close();
    stream = subscribe();
  });
  const subscribe = () =>
    relay.open({
      paneId: firstPane,
      attachmentId: firstAttachment,
      attachFrame: () =>
        encodeTerminalFrame({
          kind: TerminalFrameKind.attach,
          paneId: firstPane,
          attachmentId: firstAttachment,
        }),
      onOpen: vi.fn(),
      onFrame,
      onDisconnect: vi.fn(),
    });
  stream = subscribe();
  const socket = required(Socket.instances[0]);
  socket.open();
  socket.send.mockClear();

  const output = (sequence: number) =>
    encodeTerminalFrame({
      kind: TerminalFrameKind.output,
      paneId: firstPane,
      attachmentId: firstAttachment,
      sequence,
    });
  socket.receive(output(2));
  expect(onFrame).toHaveBeenCalledTimes(1);
  expect(JSON.parse(required(socket.send.mock.calls[0])[0]).type).toBe("close");
  expect(decodeTerminalFrame(required(socket.send.mock.calls[1])[0]).kind).toBe(
    TerminalFrameKind.attach,
  );
  expect(socket.close).not.toHaveBeenCalled();

  socket.receive(output(3));
  expect(onFrame).toHaveBeenCalledTimes(2);
  stream.close();
  releaseWarmth();
  relay.dispose();
});

test("an addressed frame cannot reach another attachment even when its handler replaces that stream", () => {
  const relay = pool();
  const replacedFrame = vi.fn();
  const replacementFrame = vi.fn();
  const subscription = (attachmentId: string, onFrame: (frame: ArrayBuffer) => void) => ({
    paneId: firstPane,
    attachmentId,
    attachFrame: () =>
      encodeTerminalFrame({ kind: TerminalFrameKind.attach, paneId: firstPane, attachmentId }),
    onOpen: vi.fn(),
    onFrame,
    onDisconnect: vi.fn(),
  });
  let second: ReturnType<TerminalRelayPool["open"]>;
  const first = relay.open(
    subscription(firstAttachment, () => {
      second.close();
      second = relay.open(subscription(secondAttachment, replacementFrame));
    }),
  );
  second = relay.open(subscription(secondAttachment, replacedFrame));
  const socket = required(Socket.instances[0]);
  socket.open();

  socket.receive(
    encodeTerminalFrame({
      kind: TerminalFrameKind.output,
      paneId: firstPane,
      attachmentId: firstAttachment,
    }),
  );
  expect(replacedFrame).not.toHaveBeenCalled();
  expect(replacementFrame).not.toHaveBeenCalled();
  socket.receive(
    encodeTerminalFrame({
      kind: TerminalFrameKind.attached,
      paneId: firstPane,
      attachmentId: secondAttachment,
    }),
  );
  expect(replacementFrame).toHaveBeenCalledTimes(1);

  first.close();
  second.close();
  relay.dispose();
});

test("a disconnect callback cannot repeatedly notify its replacement", () => {
  vi.useFakeTimers();
  const relay = pool();
  let stream: ReturnType<TerminalRelayPool["open"]>;
  const onDisconnect = vi.fn(() => {
    if (onDisconnect.mock.calls.length >= 8) return;
    stream.close();
    stream = subscribe();
  });
  const subscribe = () =>
    relay.open({
      paneId: firstPane,
      attachmentId: firstAttachment,
      attachFrame: () =>
        encodeTerminalFrame({
          kind: TerminalFrameKind.attach,
          paneId: firstPane,
          attachmentId: firstAttachment,
        }),
      onOpen: vi.fn(),
      onFrame: vi.fn(),
      onDisconnect,
    });
  stream = subscribe();
  const socket = required(Socket.instances[0]);
  socket.open();
  socket.close();
  expect(onDisconnect).toHaveBeenCalledTimes(1);
  const replacement = required(Socket.instances[1]);
  replacement.open();
  expect(replacement.send).toHaveBeenCalledTimes(1);
  stream.close();
  relay.dispose();
});

test("replaces a silent half-open socket immediately on the first attach timeout, then backs off", () => {
  vi.useFakeTimers();
  const events: TelemetryRecord[] = [];
  setTelemetrySink((record) => events.push(record));
  const relay = pool();
  const releaseWarmth = relay.warm();
  const first = required(Socket.instances[0]);
  first.open();
  // Simulate a half-open socket where close() never delivers a close event synchronously.
  first.close = vi.fn(() => {
    first.readyState = 3;
  });

  const onDisconnect = vi.fn();
  const onFrame = vi.fn();
  const stream = relay.open({
    paneId: firstPane,
    attachmentId: firstAttachment,
    attachFrame: () =>
      encodeTerminalFrame({
        kind: TerminalFrameKind.attach,
        paneId: firstPane,
        attachmentId: firstAttachment,
      }),
    onOpen: vi.fn(),
    onFrame,
    onDisconnect,
  });

  vi.advanceTimersByTime(TERMINAL_ATTACH_TIMEOUT_MS - 1);
  expect(Socket.instances).toHaveLength(1);

  vi.advanceTimersByTime(1);
  expect(onDisconnect).toHaveBeenCalledTimes(1);
  expect(Socket.instances).toHaveLength(2);
  expect(events.filter((event) => event.name === "terminal.attach_timeout")).toHaveLength(1);

  // If the replacement also stays silent, consecutive timeouts use backoff instead of tight-looping.
  const second = required(Socket.instances[1]);
  second.open();
  vi.advanceTimersByTime(TERMINAL_ATTACH_TIMEOUT_MS);
  expect(onDisconnect).toHaveBeenCalledTimes(2);
  expect(Socket.instances).toHaveLength(2);
  vi.advanceTimersByTime(500);
  expect(Socket.instances).toHaveLength(3);

  const third = required(Socket.instances[2]);
  third.open();
  third.receive(
    encodeTerminalFrame({
      kind: TerminalFrameKind.attached,
      paneId: firstPane,
      attachmentId: firstAttachment,
    }),
  );
  expect(onFrame).toHaveBeenCalledTimes(1);
  // Once a frame arrives, the attach watchdog is cleared.
  vi.advanceTimersByTime(TERMINAL_ATTACH_TIMEOUT_MS * 2);
  expect(Socket.instances).toHaveLength(3);

  stream.close();
  releaseWarmth();
  relay.dispose();
});

test("keeps a shared socket open when another Pane is receiving frames during a slow attach", () => {
  vi.useFakeTimers();
  const relay = pool();
  const releaseWarmth = relay.warm();
  const socket = required(Socket.instances[0]);
  socket.open();

  const firstStream = relay.open({
    paneId: firstPane,
    attachmentId: firstAttachment,
    attachFrame: () =>
      encodeTerminalFrame({
        kind: TerminalFrameKind.attach,
        paneId: firstPane,
        attachmentId: firstAttachment,
      }),
    onOpen: vi.fn(),
    onFrame: vi.fn(),
    onDisconnect: vi.fn(),
  });
  socket.receive(
    encodeTerminalFrame({
      kind: TerminalFrameKind.attached,
      paneId: firstPane,
      attachmentId: firstAttachment,
    }),
  );

  const secondDisconnect = vi.fn();
  const secondStream = relay.open({
    paneId: secondPane,
    attachmentId: secondAttachment,
    attachFrame: () =>
      encodeTerminalFrame({
        kind: TerminalFrameKind.attach,
        paneId: secondPane,
        attachmentId: secondAttachment,
      }),
    onOpen: vi.fn(),
    onFrame: vi.fn(),
    onDisconnect: secondDisconnect,
  });

  vi.advanceTimersByTime(500);
  socket.receive(
    encodeTerminalFrame({
      kind: TerminalFrameKind.output,
      paneId: firstPane,
      attachmentId: firstAttachment,
      sequence: 1,
    }),
  );
  vi.advanceTimersByTime(TERMINAL_ATTACH_TIMEOUT_MS);
  expect(Socket.instances).toHaveLength(1);
  expect(secondDisconnect).not.toHaveBeenCalled();

  firstStream.close();
  secondStream.close();
  releaseWarmth();
  relay.dispose();
});

test("replaces a stalled handshake after the connect timeout even without a close event", () => {
  vi.useFakeTimers();
  const events: TelemetryRecord[] = [];
  setTelemetrySink((record) => events.push(record));
  const relay = pool();
  const releaseWarmth = relay.warm();
  const first = required(Socket.instances[0]);
  first.close = vi.fn(() => {
    first.readyState = 3;
  });

  vi.advanceTimersByTime(TERMINAL_CONNECT_TIMEOUT_MS);
  expect(first.close).toHaveBeenCalledTimes(1);
  expect(events).toContainEqual(
    expect.objectContaining({
      name: "client.transport_open",
      tags: { type: "terminals", route: "relay", result: "timeout" },
    }),
  );
  vi.advanceTimersByTime(500);
  expect(Socket.instances).toHaveLength(2);
  required(Socket.instances[1]).open();

  releaseWarmth();
  relay.dispose();
});

test("refreshStale replaces an idle or pending-attach socket from before control recovery", () => {
  vi.useFakeTimers();
  const relay = pool();
  const releaseWarmth = relay.warm();
  const first = required(Socket.instances[0]);
  first.open();

  vi.advanceTimersByTime(1_000);
  const controlLostAt = performance.now();
  // Idle warmed socket pre-dates the control disconnect: replace immediately.
  relay.refreshStale(controlLostAt);
  expect(Socket.instances).toHaveLength(2);
  const second = required(Socket.instances[1]);
  second.open();

  // Already opened after controlLostAt: do not replace again.
  relay.refreshStale(controlLostAt);
  expect(Socket.instances).toHaveLength(2);

  // Live attached terminal is left untouched even when control later recovers.
  const onDisconnect = vi.fn();
  const stream = relay.open({
    paneId: firstPane,
    attachmentId: firstAttachment,
    attachFrame: () =>
      encodeTerminalFrame({
        kind: TerminalFrameKind.attach,
        paneId: firstPane,
        attachmentId: firstAttachment,
      }),
    onOpen: vi.fn(),
    onFrame: vi.fn(),
    onDisconnect,
  });
  second.receive(
    encodeTerminalFrame({
      kind: TerminalFrameKind.attached,
      paneId: firstPane,
      attachmentId: firstAttachment,
    }),
  );
  vi.advanceTimersByTime(1_000);
  relay.refreshStale(performance.now());
  expect(Socket.instances).toHaveLength(2);
  expect(onDisconnect).not.toHaveBeenCalled();

  // A silent pending attach on a socket opened before the control disconnect IS replaced.
  const pendingStream = relay.open({
    paneId: secondPane,
    attachmentId: secondAttachment,
    attachFrame: () =>
      encodeTerminalFrame({
        kind: TerminalFrameKind.attach,
        paneId: secondPane,
        attachmentId: secondAttachment,
      }),
    onOpen: vi.fn(),
    onFrame: vi.fn(),
    onDisconnect: vi.fn(),
  });
  vi.advanceTimersByTime(100);
  relay.refreshStale(performance.now());
  expect(Socket.instances).toHaveLength(3);

  // If the relay is waiting in reconnect backoff when control recovers, retry immediately.
  required(Socket.instances[2]).close();
  expect(Socket.instances).toHaveLength(3);
  relay.refreshStale(performance.now());
  expect(Socket.instances).toHaveLength(4);

  stream.close();
  pendingStream.close();
  releaseWarmth();
  relay.dispose();
});
