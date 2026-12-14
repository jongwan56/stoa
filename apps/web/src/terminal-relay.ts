import { withLanguage } from "./i18n/text";
import { closeOnReloadRequired, markRelayProtocol, reloadRequired } from "./protocol-guard";
import { ReconnectBackoff } from "./reconnect-backoff";
import { recordTelemetry, startTransportOpen, type TransportOpenResult } from "./telemetry";
import { decodeTerminalFrame, TERMINAL_NIL_ID } from "./terminal-protocol";

export interface RelayTerminalStream {
  ready(): boolean;
  send(frame: ArrayBuffer): void;
  close(): void;
}

interface RelaySubscription {
  paneId: string;
  attachmentId: string;
  attachFrame: () => ArrayBuffer;
  onOpen: () => void;
  onFrame: (frame: ArrayBuffer) => void;
  onDisconnect: (attachmentClosed: boolean) => void;
}

type RelaySocket = Pick<
  WebSocket,
  "addEventListener" | "binaryType" | "close" | "readyState" | "send"
>;

const CONNECTING = 0;
const OPEN = 1;
export const TERMINAL_CONNECT_TIMEOUT_MS = 10_000;
/** How long an `attach` waits on a silent socket before treating the warmed relay as half-open. */
export const TERMINAL_ATTACH_TIMEOUT_MS = 2_000;

export class TerminalRelayPool {
  private readonly subscriptions = new Map<string, RelaySubscription>();
  private readonly attachTimers = new Map<string, number>();
  private readonly attachSentAt = new Map<string, number>();
  private socket: RelaySocket | null = null;
  private reconnectTimer: number | null = null;
  private connectTimer: number | null = null;
  private readonly backoff = new ReconnectBackoff(500, 10_000);
  private warmers = 0;
  private openedAt = Number.NEGATIVE_INFINITY;
  private lastFrameAt = Number.NEGATIVE_INFINITY;
  private staleTimeoutStrikes = 0;
  /** Ends the open timing of the current physical socket; a no-op once it has opened. */
  private endOpen: (result: TransportOpenResult) => void = () => {};

  constructor(
    private readonly createSocket: (url: string) => RelaySocket = (url) => new WebSocket(url),
  ) {}

  warm() {
    this.warmers += 1;
    this.ensureConnected();
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.warmers = Math.max(0, this.warmers - 1);
      this.closeIfIdle();
    };
  }

  open(subscription: RelaySubscription): RelayTerminalStream {
    const key = subscriptionKey(subscription.paneId, subscription.attachmentId);
    this.clearAttachTimer(key);
    this.subscriptions.set(key, subscription);
    this.ensureConnected();
    if (this.socket?.readyState === OPEN) this.attach(key, subscription);
    let active = true;
    return {
      ready: () =>
        active && this.subscriptions.get(key) === subscription && this.socket?.readyState === OPEN,
      send: (frame) => {
        if (reloadRequired() || !active || this.subscriptions.get(key) !== subscription) return;
        if (this.socket?.readyState === OPEN) this.socket.send(frame);
      },
      close: () => {
        if (!active) return;
        active = false;
        if (this.subscriptions.get(key) !== subscription) return;
        this.clearAttachTimer(key);
        this.subscriptions.delete(key);
        if (this.socket?.readyState === OPEN) {
          this.socket.send(
            JSON.stringify({
              type: "close",
              paneId: subscription.paneId,
              attachmentId: subscription.attachmentId,
            }),
          );
        }
        this.closeIfIdle();
      },
    };
  }

  /** Replaces an open relay that pre-dates a control disconnect when it is idle or still awaiting
   * its first reply on a silent socket, leaving already-live terminals untouched. */
  refreshStale(since = performance.now()) {
    if (
      !this.socket &&
      this.reconnectTimer !== null &&
      (this.warmers > 0 || this.subscriptions.size > 0)
    ) {
      this.staleTimeoutStrikes = 0;
      this.backoff.reset();
      this.ensureConnected();
      return;
    }
    const socket = this.socket;
    if (!socket || socket.readyState !== OPEN) return;
    if (this.openedAt >= since || this.lastFrameAt >= since) return;
    const silentPendingAttach = [...this.attachSentAt.values()].some(
      (sentAt) => this.lastFrameAt < sentAt,
    );
    if (this.subscriptions.size > 0 && !silentPendingAttach) return;
    this.staleTimeoutStrikes = 0;
    this.backoff.reset();
    this.disconnectSocket(socket, "abandoned", true);
  }

  dispose() {
    this.warmers = 0;
    this.subscriptions.clear();
    this.clearAllAttachTimers();
    this.clearConnectTimer();
    if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.openedAt = Number.NEGATIVE_INFINITY;
    this.lastFrameAt = Number.NEGATIVE_INFINITY;
    this.staleTimeoutStrikes = 0;
    const socket = this.socket;
    this.socket = null;
    this.endOpen("abandoned");
    socket?.close();
  }

  private ensureConnected() {
    if (reloadRequired()) return;
    if (this.socket && [CONNECTING, OPEN].includes(this.socket.readyState)) return;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const url = withLanguage(new URL("/ws/terminals", window.location.href));
    markRelayProtocol(url);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const candidate = this.createSocket(url.toString());
    this.socket = candidate;
    const stopBuildWatch = closeOnReloadRequired(() =>
      this.disconnectSocket(candidate, "abandoned", false),
    );
    candidate.addEventListener("close", stopBuildWatch, { once: true });
    this.openedAt = Number.NEGATIVE_INFINITY;
    this.lastFrameAt = Number.NEGATIVE_INFINITY;
    const endOpen = startTransportOpen("terminals", "relay");
    this.endOpen = endOpen;
    candidate.binaryType = "arraybuffer";
    this.connectTimer = window.setTimeout(() => {
      if (this.socket !== candidate) return;
      this.disconnectSocket(candidate, "timeout", false);
    }, TERMINAL_CONNECT_TIMEOUT_MS);
    candidate.addEventListener("open", () => {
      if (this.socket !== candidate) {
        candidate.close();
        return;
      }
      this.clearConnectTimer();
      this.openedAt = performance.now();
      endOpen("open");
      if (this.staleTimeoutStrikes === 0) this.backoff.reset();
      for (const [key, subscription] of [...this.subscriptions]) this.attach(key, subscription);
    });
    candidate.addEventListener("message", (event) => {
      if (this.socket !== candidate) return;
      try {
        if (typeof event.data === "string") {
          const control: unknown = JSON.parse(event.data);
          if (
            typeof control !== "object" ||
            !control ||
            !("type" in control) ||
            control.type !== "close" ||
            !("paneId" in control) ||
            !("attachmentId" in control) ||
            typeof control.paneId !== "string" ||
            typeof control.attachmentId !== "string"
          )
            return;
          const key = subscriptionKey(control.paneId, control.attachmentId);
          const subscription = this.subscriptions.get(key);
          this.clearAttachTimer(key);
          this.subscriptions.delete(key);
          subscription?.onDisconnect(true);
          this.closeIfIdle();
          return;
        }
        if (!(event.data instanceof ArrayBuffer)) return;
        const frame = decodeTerminalFrame(event.data);
        this.lastFrameAt = performance.now();
        this.staleTimeoutStrikes = 0;
        this.backoff.reset();
        if (frame.attachmentId === TERMINAL_NIL_ID)
          throw new Error("Terminal relay frame is missing an attachment");
        const key = subscriptionKey(frame.paneId, frame.attachmentId);
        this.clearAttachTimer(key);
        this.subscriptions.get(key)?.onFrame(event.data);
      } catch {
        this.disconnectSocket(candidate, "error", false);
      }
    });
    candidate.addEventListener("error", () => this.disconnectSocket(candidate, "error", false));
    candidate.addEventListener("close", () => this.disconnectSocket(candidate, "error", false));
  }

  private disconnectSocket(
    candidate: RelaySocket,
    openResult: TransportOpenResult,
    immediate: boolean,
  ) {
    if (this.socket !== candidate) return;
    this.socket = null;
    this.openedAt = Number.NEGATIVE_INFINITY;
    this.lastFrameAt = Number.NEGATIVE_INFINITY;
    this.clearConnectTimer();
    this.clearAllAttachTimers();
    this.endOpen(openResult);
    candidate.close();
    for (const [key, subscription] of [...this.subscriptions]) {
      if (this.subscriptions.get(key) === subscription) subscription.onDisconnect(false);
    }
    if (reloadRequired() || this.socket !== null || this.reconnectTimer !== null) return;
    if (this.warmers === 0 && this.subscriptions.size === 0) return;
    if (immediate) {
      this.ensureConnected();
      return;
    }
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.ensureConnected();
    }, this.backoff.next());
  }

  private attach(key: string, subscription: RelaySubscription) {
    if (this.subscriptions.get(key) !== subscription || this.socket?.readyState !== OPEN) return;
    subscription.onOpen();
    if (this.subscriptions.get(key) === subscription && this.socket?.readyState === OPEN) {
      const socket = this.socket;
      const sentAt = performance.now();
      socket.send(subscription.attachFrame());
      this.armAttachTimeout(key, subscription, socket, sentAt);
    }
  }

  private armAttachTimeout(
    key: string,
    subscription: RelaySubscription,
    socket: RelaySocket,
    sentAt: number,
  ) {
    this.clearAttachTimer(key);
    this.attachSentAt.set(key, sentAt);
    const timer = window.setTimeout(() => {
      if (this.attachTimers.get(key) !== timer) return;
      this.attachTimers.delete(key);
      this.attachSentAt.delete(key);
      if (this.socket !== socket || this.subscriptions.get(key) !== subscription) return;
      // Another Pane received a frame since this attach, so the shared WebSocket is alive.
      if (this.lastFrameAt >= sentAt) return;
      this.staleTimeoutStrikes += 1;
      recordTelemetry("terminal.attach_timeout", {
        durationMs: performance.now() - sentAt,
        tags: { pane: subscription.paneId, route: "relay" },
      });
      this.disconnectSocket(socket, "error", this.staleTimeoutStrikes === 1);
    }, TERMINAL_ATTACH_TIMEOUT_MS);
    this.attachTimers.set(key, timer);
  }

  private clearAttachTimer(key: string) {
    const timer = this.attachTimers.get(key);
    if (timer !== undefined) window.clearTimeout(timer);
    this.attachTimers.delete(key);
    this.attachSentAt.delete(key);
  }

  private clearAllAttachTimers() {
    for (const timer of this.attachTimers.values()) window.clearTimeout(timer);
    this.attachTimers.clear();
    this.attachSentAt.clear();
  }

  private clearConnectTimer() {
    if (this.connectTimer !== null) window.clearTimeout(this.connectTimer);
    this.connectTimer = null;
  }

  private closeIfIdle() {
    if (this.warmers > 0 || this.subscriptions.size > 0) return;
    this.clearAllAttachTimers();
    this.clearConnectTimer();
    if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.openedAt = Number.NEGATIVE_INFINITY;
    this.lastFrameAt = Number.NEGATIVE_INFINITY;
    this.staleTimeoutStrikes = 0;
    const socket = this.socket;
    this.socket = null;
    this.endOpen("abandoned");
    socket?.close();
  }
}

function subscriptionKey(paneId: string, attachmentId: string) {
  return `${paneId}:${attachmentId}`;
}

const terminalRelay = new TerminalRelayPool();

export function warmTerminalRelay() {
  return terminalRelay.warm();
}

export function refreshTerminalRelay(since?: number) {
  terminalRelay.refreshStale(since);
}

export function openRelayTerminal(subscription: RelaySubscription) {
  return terminalRelay.open(subscription);
}
