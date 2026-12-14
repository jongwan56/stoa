// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  AuthorizedAgentTransport,
  deferDirectAgent,
  openAgentSocket,
  warmDirectAgent,
} from "./agent-direct";
import { createSharedAgentRelay } from "./agent-relay";
import type { AgentDirectRoute } from "./generated/v3-agent-direct-route.schema";

class Socket extends EventTarget {
  readyState: 0 | 1 | 2 | 3 = 0;
  bufferedAmount = 0;
  sent: string[] = [];
  constructor(readonly url: string) {
    super();
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
  receive(value: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) }));
  }
}
const daemon = "00000000-0000-7000-8000-000000000001";
let transports: AuthorizedAgentTransport[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-08T00:00:00Z"));
});
afterEach(() => {
  for (const t of transports) t.close();
  transports = [];
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
function route(): AgentDirectRoute {
  return {
    daemonId: daemon,
    port: 57325,
    ticket: "ticket",
    expiresAt: Math.floor(Date.now() / 1000) + 90,
  };
}
function setup(
  negotiate = vi.fn<(daemonId: string, signal: AbortSignal) => Promise<AgentDirectRoute | null>>(
    async () => route(),
  ),
) {
  const sockets: Socket[] = [];
  const transport = new AuthorizedAgentTransport(daemon, negotiate, (url) => {
    const s = new Socket(url);
    sockets.push(s);
    return s as unknown as WebSocket;
  });
  transports.push(transport);
  return { transport, sockets, negotiate };
}
function required<T>(v: T | undefined): T {
  if (v === undefined) throw Error("Missing fixture");
  return v;
}
async function authorized(f: ReturnType<typeof setup>) {
  await Promise.resolve();
  const s = required(f.sockets[0]);
  s.open();
  s.receive({ type: "authorized", expiresAt: route().expiresAt });
  return s;
}

test("opens only after a Host-bound ticket is accepted; ticket never enters the URL", async () => {
  const f = setup();
  const opened = vi.fn();
  const received = vi.fn();
  f.transport.addEventListener("open", opened);
  f.transport.addEventListener("message", received);
  await Promise.resolve();
  const s = required(f.sockets[0]);
  expect(s.url).toBe("ws://127.0.0.1:57325/agents");
  s.open();
  expect(opened).not.toHaveBeenCalled();
  expect(f.transport.readyState).toBe(0);
  expect(JSON.parse(required(s.sent[0]))).toEqual({
    type: "authorize",
    ticket: "ticket",
  });
  s.receive({ type: "authorized", expiresAt: route().expiresAt });
  expect(opened).toHaveBeenCalledTimes(1);
  s.receive({ type: "event", text: "opaque" });
  expect(received).toHaveBeenCalledTimes(1);
  f.transport.send("command");
  expect(s.sent.at(-1)).toBe("command");
});

test("renewal keeps the same socket and does not emit a second open", async () => {
  const f = setup();
  const opened = vi.fn();
  f.transport.addEventListener("open", opened);
  const s = await authorized(f);
  await vi.advanceTimersByTimeAsync(45_000);
  expect(f.negotiate).toHaveBeenCalledTimes(2);
  expect(f.sockets).toHaveLength(1);
  s.receive({ type: "authorized", expiresAt: route().expiresAt });
  await vi.advanceTimersByTimeAsync(44_000);
  expect(f.transport.readyState).toBe(1);
  expect(opened).toHaveBeenCalledTimes(1);
});

test("failed or unacknowledged renewal expires instead of keeping revoked access", async () => {
  const f = setup();
  await authorized(f);
  f.negotiate.mockImplementation(() => new Promise(() => {}));
  await vi.advanceTimersByTimeAsync(90_000);
  expect(f.transport.readyState).toBe(3);
  expect(required(f.sockets[0]).readyState).toBe(3);
});

test("rejects a different Host and never connects to it", async () => {
  const f = setup(
    vi.fn(async () => ({
      ...route(),
      daemonId: "00000000-0000-7000-8000-000000000002",
    })),
  );
  await Promise.resolve();
  expect(f.transport.readyState).toBe(3);
  expect(f.sockets).toHaveLength(0);
});

test("cancels pending negotiation and times out a blocked localhost connection", async () => {
  let resolve!: (value: AgentDirectRoute) => void;
  const f = setup(
    vi.fn(
      () =>
        new Promise<AgentDirectRoute>((r) => {
          resolve = r;
        }),
    ),
  );
  f.transport.close();
  resolve(route());
  await Promise.resolve();
  expect(f.sockets).toHaveLength(0);
  const blocked = setup();
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(5000);
  expect(blocked.transport.readyState).toBe(3);
  expect(required(blocked.sockets[0]).readyState).toBe(3);
});

test("starts on relay without waiting, chooses warm direct on next entry, and falls back after loss", async () => {
  const sockets: Socket[] = [];
  vi.stubGlobal(
    "WebSocket",
    class extends Socket {
      constructor(url: string) {
        super(url);
        sockets.push(this);
      }
    },
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(route()), { status: 200 })),
  );
  const release = warmDirectAgent(daemon);
  const relay = createSharedAgentRelay();
  const first = openAgentSocket("pane", "first", daemon, relay);
  expect(first.route).toBe("shared");
  await vi.advanceTimersByTimeAsync(0);
  const local = required(sockets.find((s) => s.url.includes("127.0.0.1:57325")));
  local.open();
  local.receive({ type: "authorized", expiresAt: route().expiresAt });
  const next = openAgentSocket("pane", "next", daemon, relay);
  expect(next.route).toBe("loopback");
  await vi.advanceTimersByTimeAsync(0);
  expect(next.readyState).toBe(1);
  deferDirectAgent(daemon);
  const afterTimeout = openAgentSocket("pane", "timeout-fallback", daemon, relay);
  expect(afterTimeout.route).toBe("shared");
  afterTimeout.close();
  local.close();
  expect(next.readyState).toBe(3);
  const fallback = openAgentSocket("pane", "fallback", daemon, relay);
  expect(fallback.route).toBe("shared");
  first.close();
  next.close();
  fallback.close();
  relay.dispose();
  release();
});

test.each(["unavailable", "network", "timeout"])(
  "retries %s renewal while keeping the accepted lease",
  async (failure) => {
    const f = setup();
    const opened = vi.fn();
    f.transport.addEventListener("open", opened);
    const s = await authorized(f);
    if (failure === "unavailable") f.negotiate.mockResolvedValueOnce(null);
    if (failure === "network") f.negotiate.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    if (failure === "timeout") f.negotiate.mockImplementationOnce(() => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(failure === "timeout" ? 50_000 : 45_000);
    expect(f.transport.readyState).toBe(1);
    f.transport.send("still usable");
    expect(s.sent.at(-1)).toBe("still usable");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.negotiate).toHaveBeenCalledTimes(3);
    s.receive({ type: "authorized", expiresAt: route().expiresAt });
    // Past the original expiry, and before the next successful lease's expiry.
    await vi.advanceTimersByTimeAsync(44_000);
    expect(f.transport.readyState).toBe(1);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(f.sockets).toHaveLength(1);
  },
);

test("repeated renewal failures never extend the old lease and stop at expiry", async () => {
  const f = setup();
  const s = await authorized(f);
  f.negotiate.mockResolvedValue(null);
  await vi.advanceTimersByTimeAsync(89_999);
  expect(f.transport.readyState).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.transport.readyState).toBe(3);
  expect(s.readyState).toBe(3);
  const count = f.negotiate.mock.calls.length;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.negotiate).toHaveBeenCalledTimes(count);
});

test("a mismatched renewal closes immediately rather than retrying", async () => {
  const f = setup();
  await authorized(f);
  f.negotiate.mockImplementation(async () => ({ ...route(), port: 57326 }));
  await vi.advanceTimersByTimeAsync(45_000);
  expect(f.transport.readyState).toBe(3);
});

test.each([401, 403])("HTTP %s revocation closes before the lease expires", async (status) => {
  const fetch = vi.fn(async () => new Response(JSON.stringify(route()), { status: 200 }));
  vi.stubGlobal("fetch", fetch);
  const sockets: Socket[] = [];
  const transport = new AuthorizedAgentTransport(daemon, undefined, (url) => {
    const socket = new Socket(url);
    sockets.push(socket);
    return socket;
  });
  transports.push(transport);
  await vi.advanceTimersByTimeAsync(0);
  const socket = required(sockets[0]);
  socket.open();
  socket.receive({ type: "authorized", expiresAt: route().expiresAt });
  fetch.mockImplementation(async () => new Response(null, { status }));
  await vi.advanceTimersByTimeAsync(45_000);
  expect(transport.readyState).toBe(3);
  expect(socket.readyState).toBe(3);
});

test("closing during a renewal cancels the request and ignores its late response", async () => {
  const f = setup();
  const s = await authorized(f);
  let resolve!: (value: AgentDirectRoute) => void;
  let signal!: AbortSignal;
  f.negotiate.mockImplementationOnce((_, incoming) => {
    signal = incoming;
    return new Promise((done) => {
      resolve = done;
    });
  });
  await vi.advanceTimersByTimeAsync(45_000);
  f.transport.close();
  expect(signal.aborted).toBe(true);
  const count = s.sent.length;
  resolve(route());
  await vi.advanceTimersByTimeAsync(60_000);
  expect(s.sent).toHaveLength(count);
  expect(f.negotiate).toHaveBeenCalledTimes(2);
});

test.each([408, 429, 503])(
  "HTTP %s renewal retries without closing the accepted socket",
  async (status) => {
    const fetch = vi.fn(async () => new Response(JSON.stringify(route()), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const socket = new Socket("local");
    const transport = new AuthorizedAgentTransport(daemon, undefined, () => socket);
    transports.push(transport);
    await vi.advanceTimersByTimeAsync(0);
    socket.open();
    socket.receive({ type: "authorized", expiresAt: route().expiresAt });
    fetch.mockResolvedValueOnce(new Response(null, { status }));
    await vi.advanceTimersByTimeAsync(45_000);
    expect(transport.readyState).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetch).toHaveBeenCalledTimes(3);
    socket.receive({ type: "authorized", expiresAt: route().expiresAt });
    await vi.advanceTimersByTimeAsync(44_000);
    expect(transport.readyState).toBe(1);
  },
);

test("remote Hosts skip loopback; an unknown Host remembers a failed probe across revisits", async () => {
  const negotiate = vi.fn(async () => Response.json(null));
  vi.stubGlobal("fetch", negotiate);
  warmDirectAgent(daemon, { platform: "android" })();
  warmDirectAgent(daemon, { platform: "macos", localDaemonId: "other" })();
  expect(negotiate).not.toHaveBeenCalled();
  const release = warmDirectAgent(daemon);
  await vi.advanceTimersByTimeAsync(1000);
  release();
  const again = warmDirectAgent(daemon);
  await vi.advanceTimersByTimeAsync(58_999);
  expect(negotiate).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(negotiate).toHaveBeenCalledTimes(2);
  again();
});
