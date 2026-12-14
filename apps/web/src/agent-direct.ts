import { LocalAgentSocket } from "./agent-local-socket";
import {
  AgentRelayPool,
  type SharedAgentRelay,
  type Transport,
  watchAgentRelayResume,
} from "./agent-relay";
import { invalidateRelayHostKey, loadRelayHostKey } from "./e2e/enrollment";
import { validateAgentDirectAuth, validateAgentDirectRoute } from "./generated/protocol-validators";
import type { AgentDirectAuth } from "./generated/v3-agent-direct-auth.schema";
import type { AgentDirectRoute } from "./generated/v3-agent-direct-route.schema";
import { requireHost } from "./host-operations";
import type { NativeEnvironment } from "./native-bridge";
import { serverFetch } from "./protocol-guard";

class AgentRouteRejected extends Error {}

/** Exposes open only after both the Server and the local Daemon authorize this transport. */
export class AuthorizedAgentTransport extends EventTarget implements Transport {
  readyState: 0 | 1 | 2 | 3 = 0;
  private socket: Transport | null = null;
  private readonly abort = new AbortController();
  private renewal: ReturnType<typeof setTimeout> | undefined;
  private deadline: ReturnType<typeof setTimeout> | undefined;
  private expectedExpiry = 0;
  private localPort: number | undefined;
  constructor(
    readonly daemonId: string,
    private readonly negotiate: (
      daemonId: string,
      signal: AbortSignal,
    ) => Promise<AgentDirectRoute | null> = fetchRoute,
    private readonly createSocket: (url: string) => Transport = (url) =>
      new LocalAgentSocket(daemonId, url),
  ) {
    super();
    this.deadline = setTimeout(() => this.close(), 5_000);
    void this.start();
  }
  get bufferedAmount() {
    return this.socket?.bufferedAmount ?? 0;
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
  private async start() {
    try {
      const route = await this.negotiate(this.daemonId, this.abort.signal);
      if (this.readyState === 3) return;
      if (!this.validRoute(route)) {
        this.close();
        return;
      }
      this.localPort = route.port;
      // Never accept a host or URL from a response: only loopback and the validated port.
      const socket = this.createSocket(`ws://127.0.0.1:${route.port}/agents`);
      this.socket = socket;
      socket.addEventListener("open", () => this.authorize(route));
      socket.addEventListener("message", (event) => {
        if (this.readyState === 3) return;
        try {
          const value: unknown = JSON.parse(String(event.data));
          if (validateAgentDirectAuth(value)) {
            const auth = value as AgentDirectAuth;
            if (auth.type !== "authorized" || auth.expiresAt !== this.expectedExpiry) {
              this.close();
              return;
            }
            const first = this.readyState === 0;
            this.readyState = 1;
            clearTimeout(this.deadline);
            const remaining = auth.expiresAt * 1000 - Date.now();
            this.deadline = setTimeout(() => this.close(), Math.max(0, remaining));
            clearTimeout(this.renewal);
            this.renewal = setTimeout(() => void this.renew(), Math.max(1000, remaining - 45_000));
            if (first) this.dispatchEvent(new Event("open"));
          } else if (this.readyState === 1) {
            this.dispatchEvent(new MessageEvent("message", { data: event.data }));
          } else {
            this.close();
          }
        } catch {
          this.close();
        }
      });
      socket.addEventListener("error", () => this.close());
      socket.addEventListener("close", () => this.close());
    } catch {
      this.close();
    }
  }
  private validRoute(route: AgentDirectRoute | null): route is AgentDirectRoute {
    return (
      !!route &&
      route.daemonId === this.daemonId &&
      Number.isInteger(route.port) &&
      route.port > 0 &&
      route.port <= 65535 &&
      route.expiresAt * 1000 > Date.now() &&
      route.expiresAt * 1000 <= Date.now() + 95_000
    );
  }
  private authorize(route: AgentDirectRoute) {
    if (this.readyState === 3) return;
    this.expectedExpiry = route.expiresAt;
    this.socket?.send(JSON.stringify({ type: "authorize", ticket: route.ticket }));
  }
  private async renew() {
    const request = new AbortController();
    const cancel = () => request.abort();
    this.abort.signal.addEventListener("abort", cancel, { once: true });
    const timeout = setTimeout(cancel, 5_000);
    try {
      // Bound a stalled request as well as a rejected fetch. Never move the lease
      // deadline until the local Daemon acknowledges a fresh Server-issued ticket.
      const route = await Promise.race([
        this.negotiate(this.daemonId, request.signal),
        new Promise<never>((_, reject) => {
          request.signal.addEventListener(
            "abort",
            () => reject(new Error("Route request aborted")),
            {
              once: true,
            },
          );
        }),
      ]);
      if (this.readyState !== 1) return;
      if (route === null) {
        this.retryRenewal();
        return;
      }
      if (!this.validRoute(route) || route.port !== this.localPort) {
        this.close();
        return;
      }
      this.authorize(route);
    } catch (error) {
      if (error instanceof AgentRouteRejected) this.close();
      else this.retryRenewal();
    } finally {
      clearTimeout(timeout);
      this.abort.signal.removeEventListener("abort", cancel);
    }
  }
  private retryRenewal() {
    if (this.readyState !== 1) return;
    clearTimeout(this.renewal);
    this.renewal = setTimeout(() => void this.renew(), 2_000);
  }
  send(data: string) {
    if (this.readyState === 1) this.socket?.send(data);
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.abort.abort();
    clearTimeout(this.renewal);
    clearTimeout(this.deadline);
    this.socket?.close();
    this.dispatchEvent(new Event("close"));
  }
}
async function fetchRoute(daemonId: string, signal: AbortSignal): Promise<AgentDirectRoute | null> {
  await requireHost(daemonId);
  const response = await serverFetch(`/api/agent-routes/${encodeURIComponent(daemonId)}`, {
    method: "POST",
    credentials: "same-origin",
    signal,
  });
  if (!response.ok) {
    if (response.status >= 500 || response.status === 408 || response.status === 429) return null;
    throw new AgentRouteRejected("Agent route authorization rejected");
  }
  let value: unknown;
  try {
    value = await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) throw new AgentRouteRejected("Invalid Agent route response");
    throw error;
  }
  // null means the Host is temporarily unavailable, including control reconnection.
  if (value === null) return null;
  if (!validateAgentDirectRoute(value))
    throw new AgentRouteRejected("Invalid Agent route response");
  return value as AgentDirectRoute;
}

type Probe = { retryAt: number };
const direct = new Map<
  string,
  { pool: AgentRelayPool; users: number; blockedUntil: number; probe?: Probe }
>();
// Preserve a failed browser probe when moving away and back to the same Host.
const recentFailures = new Map<string, number>();
export function warmDirectAgent(
  daemonId: string | undefined,
  shell?: Pick<NativeEnvironment, "platform" | "localDaemonId"> | null,
) {
  if (
    !daemonId ||
    shell?.platform === "android" ||
    (shell?.localDaemonId && shell.localDaemonId !== daemonId)
  )
    return () => {};
  let entry = direct.get(daemonId);
  if (!entry) {
    for (const [host, until] of recentFailures)
      if (until <= Date.now()) recentFailures.delete(host);
    const probe =
      shell?.localDaemonId === daemonId
        ? undefined
        : { retryAt: recentFailures.get(daemonId) ?? 0 };
    entry = {
      pool: new AgentRelayPool(
        () => new AuthorizedAgentTransport(daemonId),
        "loopback",
        undefined,
        probe,
      ),
      users: 0,
      blockedUntil: 0,
      probe,
    };
    direct.set(daemonId, entry);
  }
  entry.users++;
  const stopRecovery = watchAgentRelayResume(entry.pool);
  const release = entry.pool.warm();
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    stopRecovery();
    release();
    entry.users--;
    // Active Pane channels keep their pool alive; no background probes after the view closes.
    if (entry.users === 0) {
      if (entry.probe && entry.probe.retryAt > Date.now())
        recentFailures.set(daemonId, entry.probe.retryAt);
      else recentFailures.delete(daemonId);
      direct.delete(daemonId);
    }
  };
}
export function openAgentSocket(
  paneId: string,
  attachmentId: string,
  daemonId: string | undefined,
  relay: SharedAgentRelay,
) {
  const entry = daemonId ? direct.get(daemonId) : undefined;
  const candidate = entry && entry.blockedUntil <= Date.now() ? entry.pool : undefined;
  const key = daemonId
    ? async () => {
        const host = await loadRelayHostKey(daemonId);
        return {
          keyRef: { kind: "host" as const, daemonId, generation: host.generation },
          root: host.root,
          invalidate: () => invalidateRelayHostKey(daemonId),
        };
      }
    : undefined;
  return candidate?.ready()
    ? candidate.open(paneId, attachmentId, key)
    : relay.open(paneId, attachmentId, key);
}

export function deferDirectAgent(daemonId: string | undefined) {
  const entry = daemonId ? direct.get(daemonId) : undefined;
  if (entry) entry.blockedUntil = Date.now() + 60_000;
}
