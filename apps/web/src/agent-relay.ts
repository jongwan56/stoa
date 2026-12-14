import { ResumeConnectWindow, watchConnectionActivity } from "./connection-activity";
import { type AgentKeySource, agentStream } from "./e2e/agent-stream";
import { validateAgentRelayMessage } from "./generated/protocol-validators";
import type { AgentClientMessage } from "./generated/v3-agent-client-message.schema";
import type { AgentDaemonMessage } from "./generated/v3-agent-daemon-message.schema";
import type { AgentRelayMessage } from "./generated/v3-agent-relay-message.schema";
import { withLanguage } from "./i18n/text";
import { closeOnReloadRequired, markRelayProtocol, reloadRequired } from "./protocol-guard";
import { ReconnectBackoff } from "./reconnect-backoff";
import {
  networkClass,
  recordConnectNetwork,
  recordTelemetry,
  startTransportOpen,
  type TransportOpenResult,
} from "./telemetry";

export type Transport = Pick<
  WebSocket,
  "addEventListener" | "readyState" | "bufferedAmount" | "send" | "close"
>;
const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 3;
export const AGENT_CONNECT_TIMEOUT_MS = 10_000;

/** Authenticated frames have already been decoded and checked against their
 * headers. Unsealed sockets (including the fixture Host) still supply JSON. */
export function agentMessage(event: MessageEvent<string | AgentDaemonMessage>): AgentDaemonMessage {
  return typeof event.data === "string" ? JSON.parse(event.data) : event.data;
}

/** A Pane's socket lifecycle, independent of the shared physical connection. */
export class AgentSocket extends EventTarget {
  readyState = CONNECTING;
  responseDeadline?: number;
  /** A physical connection retries once in the pool, without a second per-Pane backoff. */
  closeReason: "channel" | "transport" | "suspended" = "channel";
  private readonly secure?: ReturnType<typeof agentStream>;

  constructor(
    readonly paneId: string,
    readonly attachmentId: string,
    private readonly pool: AgentRelayPool,
    key?: AgentKeySource,
  ) {
    super();
    if (key) {
      this.secure = agentStream(
        paneId,
        attachmentId,
        key,
        (data) => pool.send(this, data),
        (data) => this.dispatchEvent(new MessageEvent("message", { data })),
        () => this.close(),
      );
    }
  }

  get route() {
    return this.pool.route;
  }

  get bufferedAmount() {
    return this.pool.bufferedAmount;
  }

  override addEventListener<K extends keyof WebSocketEventMap>(
    type: K,
    listener: (event: WebSocketEventMap[K]) => void,
    options?: boolean | AddEventListenerOptions,
  ): void;
  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void;
  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) {
    super.addEventListener(type, listener, options);
  }

  send(data: string) {
    if (this.readyState !== OPEN) return;
    const message = JSON.parse(data) as AgentClientMessage;
    if (message.paneId !== this.paneId || message.attachmentId !== this.attachmentId) {
      throw new Error("Agent message belongs to a different attachment");
    }
    if (this.secure) this.secure.send(data);
    else this.pool.send(this, data);
  }

  receive(data: string) {
    if (this.secure) this.secure.frame(data);
    else this.dispatchEvent(new MessageEvent("message", { data }));
  }

  close(options?: { responseTimeoutSince: number }) {
    this.pool.close(this, options);
  }

  opened(responseDeadline = performance.now() + AGENT_CONNECT_TIMEOUT_MS) {
    if (this.readyState !== CONNECTING) return;
    this.responseDeadline = responseDeadline;
    this.readyState = OPEN;
    this.dispatchEvent(new Event("open"));
  }

  closed(reason: AgentSocket["closeReason"] = "channel") {
    if (this.readyState === CLOSED) return;
    this.closeReason = reason;
    this.readyState = CLOSED;
    this.secure?.close();
    this.dispatchEvent(new Event("close"));
  }
}

/** Warm once per Workspace; attaching another Pane needs no new TCP/TLS/WebSocket handshake. */
export class AgentRelayPool {
  private readonly channels = new Map<string, AgentSocket>();
  private socket: Transport | null = null;
  private openedAt: number | null = null;
  private lastFrameAt = Number.NEGATIVE_INFINITY;
  private warmers = 0;
  private readonly backoff: ReconnectBackoff;
  private reconnectTimer: number | null = null;
  private connectTimer: number | null = null;
  /** Ends the open timing of the current physical socket; a no-op once it has opened. */
  private endOpen: (result: TransportOpenResult) => void = () => {};
  private active = true;
  private readonly resume = new ResumeConnectWindow();

  constructor(
    private readonly createSocket: (url: string) => Transport = (url) => new WebSocket(url),
    readonly route: "shared" | "loopback" = "shared",
    /** The Server socket path; a share link's guest has its own. */
    private readonly path = "/ws/agents",
    /** Unknown-locality Hosts get one speculative probe per minute after a failed open. */
    private readonly probe?: { retryAt: number },
  ) {
    this.backoff = new ReconnectBackoff(500, route === "loopback" ? 60_000 : 10_000);
  }

  ready() {
    return this.socket?.readyState === OPEN;
  }

  get bufferedAmount() {
    return this.socket?.bufferedAmount ?? 0;
  }

  warm() {
    this.warmers++;
    this.ensureConnected();
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.warmers = Math.max(0, this.warmers - 1);
      this.closeIfIdle();
    };
  }

  open(paneId: string, attachmentId: string, loadKey?: AgentKeySource) {
    const key = channelKey(paneId, attachmentId);
    this.channels.get(key)?.close();
    const channel = new AgentSocket(paneId, attachmentId, this, loadKey);
    this.channels.set(key, channel);
    this.ensureConnected();
    // Match WebSocket's asynchronous open so the caller can install its handlers first.
    if (this.active && this.socket?.readyState === OPEN)
      queueMicrotask(() => {
        if (this.active && this.channels.get(key) === channel && this.socket?.readyState === OPEN)
          channel.opened();
      });
    return channel;
  }

  send(channel: AgentSocket, data: string) {
    if (
      !reloadRequired() &&
      this.channels.get(channelKey(channel.paneId, channel.attachmentId)) === channel &&
      this.socket?.readyState === OPEN
    )
      this.socket.send(data);
  }

  close(channel: AgentSocket, options?: { responseTimeoutSince: number }) {
    const key = channelKey(channel.paneId, channel.attachmentId);
    if (this.channels.get(key) !== channel) return;
    const socket = this.socket;
    if (
      this.route === "shared" &&
      socket &&
      options &&
      this.lastFrameAt < options.responseTimeoutSince
    ) {
      this.replaceStale(socket, "attachTimeout", channel.paneId);
      return;
    }
    this.channels.delete(key);
    if (channel.readyState === OPEN && this.socket?.readyState === OPEN) {
      this.socket.send(
        JSON.stringify({
          type: "detach",
          paneId: channel.paneId,
          attachmentId: channel.attachmentId,
        } satisfies AgentClientMessage),
      );
    }
    channel.closed();
    this.closeIfIdle();
  }

  /** The control socket can recover before WebKit reports that the old Agent socket closed. */
  refreshAfterControlRecovery(since: number) {
    if (
      this.socket &&
      this.openedAt !== null &&
      this.openedAt < since &&
      this.lastFrameAt < since
    ) {
      this.replaceStale(this.socket, "controlRecovery");
    }
  }

  private replaceStale(
    socket: Transport,
    reason: "controlRecovery" | "attachTimeout",
    pane?: string,
  ) {
    recordTelemetry("agent.transport_replaced", {
      tags: { route: this.route, reason, ...(pane ? { pane } : {}) },
      values: { channels: this.channels.size },
    });
    this.disconnectSocket(socket, "abandoned", reason === "controlRecovery");
  }

  dispose() {
    this.warmers = 0;
    const channels = [...this.channels.values()];
    this.channels.clear();
    this.closeIfIdle();
    for (const channel of channels) channel.closed();
  }

  /** Suspend physical work without disposing Pane owners or their queued sends. Their next
   * logical channels wait here until resume opens a fresh transport, without accumulating retry.
   * After an Android foreground resume, transports that do not open quickly are replaced at once. */
  setActive(active: boolean, foreground = false) {
    if (this.active === active) return 0;
    this.active = active;
    this.backoff.reset();
    if (active) {
      if (foreground) this.resume.start();
      this.ensureConnected();
      return 0;
    }
    this.resume.end();
    const previous = this.socket;
    this.socket = null;
    this.endOpen("abandoned");
    this.clearConnectTimer();
    if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const channels = [...this.channels.values()];
    this.channels.clear();
    for (const channel of channels) channel.closed("suspended");
    previous?.close();
    return channels.length;
  }

  /** A network return skips the remaining backoff of a transport that is waiting to retry. */
  retryNow() {
    if (!this.active || this.socket || this.reconnectTimer === null) return;
    window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.backoff.reset();
    this.ensureConnected();
  }

  private ensureConnected() {
    // Let a closing transport deliver close to all existing channels before replacement.
    if (
      !this.active ||
      reloadRequired() ||
      this.reconnectTimer !== null ||
      this.socket ||
      (this.warmers === 0 && this.channels.size === 0)
    )
      return;
    if (this.probe && this.probe.retryAt > Date.now()) {
      this.reconnectTimer = window.setTimeout(() => {
        this.reconnectTimer = null;
        this.ensureConnected();
      }, this.probe.retryAt - Date.now());
      return;
    }
    const url = withLanguage(new URL(this.path, window.location.href));
    if (this.route === "shared") markRelayProtocol(url);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const deadline = performance.now() + AGENT_CONNECT_TIMEOUT_MS;
    const candidate = this.createSocket(url.toString());
    this.socket = candidate;
    const stopBuildWatch = closeOnReloadRequired(() => this.setActive(false));
    candidate.addEventListener("close", stopBuildWatch, { once: true });
    this.openedAt = null;
    this.lastFrameAt = Number.NEGATIVE_INFINITY;
    const endOpen = startTransportOpen("agents", this.route);
    this.endOpen = endOpen;
    const resumeDeadline = this.resume.deadline();
    this.connectTimer = window.setTimeout(() => {
      if (this.socket !== candidate) return;
      recordTelemetry("agent.socket_connect_timeout", {
        tags: { route: this.route, deadline: resumeDeadline === null ? "normal" : "resume" },
        values: { readyState: candidate.readyState },
      });
      this.disconnectSocket(candidate, "timeout", resumeDeadline !== null);
    }, resumeDeadline ?? AGENT_CONNECT_TIMEOUT_MS);
    candidate.addEventListener("open", () => {
      if (this.socket !== candidate) {
        candidate.close();
        return;
      }
      this.clearConnectTimer();
      this.openedAt = performance.now();
      if (this.probe) this.probe.retryAt = 0;
      endOpen("open");
      this.backoff.reset();
      this.resume.end();
      for (const channel of [...this.channels.values()]) channel.opened(deadline);
    });
    candidate.addEventListener("message", (event) => {
      if (this.socket !== candidate) return;
      try {
        const value: unknown = JSON.parse(String(event.data));
        if (!validateAgentRelayMessage(value)) throw new Error("Invalid Agent relay envelope");
        const envelope = value as AgentRelayMessage;
        this.lastFrameAt = performance.now();
        const key = channelKey(envelope.paneId, envelope.attachmentId);
        const channel = this.channels.get(key);
        if (!channel) return;
        if (envelope.type === "closed") {
          this.channels.delete(key);
          channel.closed();
          this.closeIfIdle();
        } else if (envelope.type === "event") {
          channel.receive(envelope.text);
        } else {
          throw new Error("Invalid Agent relay envelope");
        }
      } catch {
        this.disconnectSocket(candidate, "error");
      }
    });
    candidate.addEventListener("error", () => this.disconnectSocket(candidate, "error"));
    candidate.addEventListener("close", () => this.disconnectSocket(candidate, "error"));
  }

  private disconnectSocket(candidate: Transport, result: TransportOpenResult, immediate = false) {
    if (this.socket !== candidate) return;
    if (this.probe && this.openedAt === null) this.probe.retryAt = Date.now() + 60_000;
    this.endOpen(result);
    this.socket = null;
    this.clearConnectTimer();
    const channels = [...this.channels.values()];
    this.channels.clear();
    candidate.close();
    // Schedule the pool retry before notifying channels so they cannot open competing sockets.
    if (this.active && (this.warmers > 0 || channels.length > 0)) {
      this.reconnectTimer = window.setTimeout(
        () => {
          this.reconnectTimer = null;
          this.ensureConnected();
        },
        immediate ? 0 : this.backoff.next(),
      );
    }
    for (const channel of channels) channel.closed("transport");
  }

  private clearConnectTimer() {
    if (this.connectTimer !== null) window.clearTimeout(this.connectTimer);
    this.connectTimer = null;
  }

  private closeIfIdle() {
    if (this.warmers > 0 || this.channels.size > 0) return;
    if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.clearConnectTimer();
    const socket = this.socket;
    this.socket = null;
    this.endOpen("abandoned");
    socket?.close();
  }
}

function channelKey(paneId: string, attachmentId: string) {
  return `${paneId}:${attachmentId}`;
}
const sharedRelays = new Set<AgentRelayPool>();

/** One relay per mounted Pane connection. Opening a Pane starts a handshake immediately,
 * independently of a socket that another Pane is already using. */
export function createSharedAgentRelay() {
  let pool: AgentRelayPool | undefined;
  let stopRecovery: (() => void) | undefined;
  return {
    open(paneId: string, attachmentId: string, key?: AgentKeySource) {
      if (!pool) {
        pool = new AgentRelayPool();
        sharedRelays.add(pool);
        stopRecovery = watchAgentRelayResume(pool);
      }
      return pool.open(paneId, attachmentId, key);
    },
    dispose() {
      if (!pool) return;
      stopRecovery?.();
      sharedRelays.delete(pool);
      pool.dispose();
      pool = undefined;
      stopRecovery = undefined;
    },
  };
}

export type SharedAgentRelay = ReturnType<typeof createSharedAgentRelay>;

export function refreshAgentRelay(since: number) {
  for (const pool of sharedRelays) pool.refreshAfterControlRecovery(since);
}

export function watchAgentRelayResume(pool: AgentRelayPool) {
  let suspendedAt = performance.now();
  let channels = 0;
  const activity = watchConnectionActivity((active, cause) => {
    if (cause === "network") {
      if (active && activity.online) pool.retryNow();
      return;
    }
    if (!active) {
      suspendedAt = performance.now();
      channels = pool.setActive(false);
      return;
    }
    pool.setActive(true, activity.android);
    const network = networkClass();
    const resumedAt = performance.now();
    recordTelemetry("agent.transport_resume", {
      durationMs: resumedAt - suspendedAt,
      values: { channels, atMs: resumedAt },
      tags: { route: pool.route, ...(network ? { network } : {}) },
    });
    if (activity.android && pool.route === "shared") recordConnectNetwork("resume");
  });
  channels = pool.setActive(activity.active);
  return () => activity.dispose();
}
