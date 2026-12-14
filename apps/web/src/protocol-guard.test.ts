// @vitest-environment jsdom
import { root } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { PROTOCOL_MAJOR } from "./generated/protocol";
import { configureHostOperations } from "./host-operations";
import type { Projection } from "./model";

const PROTOCOL = String(PROTOCOL_MAJOR);
const OTHER_PROTOCOL = String(PROTOCOL_MAJOR + 1);

beforeEach(() => vi.resetModules());
afterEach(() => vi.unstubAllGlobals());

class Socket extends EventTarget {
  readyState = 0;
  binaryType = "";
  bufferedAmount = 0;
  send = vi.fn();
  close = vi.fn(() => {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  });
  constructor(readonly url: string) {
    super();
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
}

test("Web fetches mark every protected method and leave GET alone", async () => {
  const { serverFetch } = await import("./protocol-guard");
  const intercepted = vi.fn(async (_path: string, _init: RequestInit) => new Response());
  vi.stubGlobal("fetch", intercepted);
  for (const method of ["POST", "PUT", "DELETE"]) {
    await serverFetch("/api/mutations", { method, headers: { other: "kept" } });
  }
  await serverFetch("/api/bootstrap", { method: "GET" });
  expect(
    intercepted.mock.calls.map(([, init]) => new Headers(init.headers).get("X-Stoa-Protocol")),
  ).toEqual([PROTOCOL, PROTOCOL, PROTOCOL, null]);
  expect(new Headers(intercepted.mock.calls[0]?.[1].headers).get("other")).toBe("kept");
});

test("a newer Web of the same protocol major leaves the page and its relays open", async () => {
  const { reloadRequired, serverFetch } = await import("./protocol-guard");
  const { AgentRelayPool } = await import("./agent-relay");
  const sockets: Socket[] = [];
  const agent = new AgentRelayPool((url: string) => {
    const socket = new Socket(url);
    sockets.push(socket);
    return socket as unknown as WebSocket;
  });
  agent.open("pane", "attachment");
  for (const socket of sockets) socket.open();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json(
        { web: { version: "next", commit: null, fingerprint: "next" } },
        {
          headers: { "X-Stoa-Protocol": PROTOCOL },
        },
      ),
    ),
  );
  await serverFetch("/api/versions");
  expect(reloadRequired()).toBe(false);
  expect(sockets.map((socket) => socket.close.mock.calls.length)).toEqual([0]);
  await serverFetch("/api/mutations", { method: "POST", body: "draft" });
  agent.dispose();
});

test("every Web fetch asks the Server for this device's language", async () => {
  localStorage.setItem("stoa.language", "en");
  try {
    const { serverFetch } = await import("./protocol-guard");
    const intercepted = vi.fn(async (_path: string, _init: RequestInit) => new Response());
    vi.stubGlobal("fetch", intercepted);
    await serverFetch("/api/versions", { cache: "no-store" });
    await serverFetch("/api/mutations", { method: "POST" });
    expect(
      intercepted.mock.calls.map(([, init]) => new Headers(init.headers).get("Accept-Language")),
    ).toEqual(["en", "en"]);
  } finally {
    localStorage.removeItem("stoa.language");
  }
});

test("another protocol major in a response closes agent, guest and terminal relays and prevents another send", async () => {
  const { reloadRequired, serverFetch } = await import("./protocol-guard");
  const { AgentRelayPool } = await import("./agent-relay");
  const { TerminalRelayPool } = await import("./terminal-relay");
  const sockets: Socket[] = [];
  const open = (url: string) => {
    const socket = new Socket(url);
    sockets.push(socket);
    return socket as unknown as WebSocket;
  };
  const agent = new AgentRelayPool(open);
  const guest = new AgentRelayPool(open, "shared", "/ws/shares/test-share/agents");
  const terminal = new TerminalRelayPool(open);
  const channel = agent.open("pane", "attachment");
  guest.warm();
  const stream = terminal.open({
    paneId: "pane",
    attachmentId: "attachment",
    attachFrame: () => new ArrayBuffer(0),
    onOpen: vi.fn(),
    onFrame: vi.fn(),
    onDisconnect: vi.fn(),
  });
  expect(sockets.map((socket) => new URL(socket.url).pathname)).toEqual([
    "/ws/agents",
    "/ws/shares/test-share/agents",
    "/ws/terminals",
  ]);
  expect(
    sockets.every((socket) => new URL(socket.url).searchParams.get("protocol") === PROTOCOL),
  ).toBe(true);
  for (const socket of sockets) socket.open();

  const intercepted = vi.fn(
    async () => new Response(null, { headers: { "X-Stoa-Protocol": OTHER_PROTOCOL } }),
  );
  vi.stubGlobal("fetch", intercepted);
  await serverFetch("/api/bootstrap");
  expect(reloadRequired()).toBe(true);
  const sends = sockets.map((socket) => socket.send.mock.calls.length);
  expect(sockets.every((socket) => socket.close.mock.calls.length === 1)).toBe(true);
  channel.send(JSON.stringify({ paneId: "pane", attachmentId: "attachment" }));
  stream.send(new ArrayBuffer(1));
  agent.warm();
  terminal.warm();
  expect(sockets.map((socket) => socket.send.mock.calls.length)).toEqual(sends);
  await expect(serverFetch("/api/mutations", { method: "POST", body: "draft" })).rejects.toThrow(
    "새로 고침이 필요합니다",
  );
  expect(intercepted).toHaveBeenCalledTimes(1);
  terminal.dispose();
  agent.dispose();
  guest.dispose();
});

test("a reload_required rejection locks the page even without a protocol header", async () => {
  const { ApiError, api } = await import("./api");
  const { WebReloadRequired } = await import("./protocol-guard");
  const intercepted = vi.fn(async () =>
    Response.json({ code: "reload_required" }, { status: 409 }),
  );
  vi.stubGlobal("fetch", intercepted);
  const reset = configureHostOperations({
    projection: () => ({ daemons: { host: { id: "host" } } }) as unknown as Projection,
    require: () => {},
    ready: () => true,
  });
  try {
    await expect(
      api.mutate({
        clientId: "client",
        mutationId: "mutation",
        targetDaemonId: "host",
        command: { type: "workspaceReorder", workspaceId: "workspace", position: 0 },
      }),
    ).rejects.toBeInstanceOf(ApiError);
    await expect(
      api.mutate({
        clientId: "client",
        mutationId: "mutation",
        targetDaemonId: "host",
        command: { type: "workspaceReorder", workspaceId: "workspace", position: 0 },
      }),
    ).rejects.toBeInstanceOf(WebReloadRequired);
    expect(intercepted).toHaveBeenCalledTimes(1);
  } finally {
    reset();
  }
});

test("the Composer keeps its typed text and attachments when the Server speaks another protocol", async () => {
  const { observeServerProtocol } = await import("./protocol-guard");
  const { composerSend } = await import("./agent/composer/send");
  const submit = vi.fn();
  const text = vi.fn();
  const attachments = vi.fn();
  const settle = vi.fn();
  root((dispose) => {
    try {
      const composer = composerSend({
        currentText: () => "draft",
        model: null,
        agentId: "agent",
        cwd: () => "/work",
        client: () => null,
        running: () => false,
        steers: () => false,
        attachments: { readyToSend: () => null } as never,
        submit,
        setText: text,
        setAttachments: attachments,
        settleDraft: settle,
        imagesFailed: vi.fn(),
      });
      observeServerProtocol(OTHER_PROTOCOL);
      composer.submit({ text: "draft", attachments: [], cwd: "/work" });
      expect(submit).not.toHaveBeenCalled();
      expect(text).not.toHaveBeenCalled();
      expect(attachments).not.toHaveBeenCalled();
      expect(settle).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });
});
