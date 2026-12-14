import { type Accessor, computed, effect, onCleanup, signal } from "@stoa/view";
import { text } from "@/i18n/text";
import { api } from "./api";
import type { IdentitySync } from "./components/identity";
import { ResumeConnectWindow, watchConnectionActivity } from "./connection-activity";
import { type ControlSocket, NativeControlSocket } from "./control-socket";
import { receiveConversationEvent, reloadConversations } from "./conversation";
import { hostKeysChanged } from "./e2e/key-events";
import { PROTOCOL_MAJOR } from "./generated/protocol";
import { validateServerMessage } from "./generated/protocol-validators";
import type { BootstrapSnapshot } from "./generated/v3-bootstrap.schema";
import type { AgentPaneStatus, ServerMessage } from "./generated/v3-server-message.schema";
import { withLanguage } from "./i18n/text";
import { clientId } from "./ids";
import {
  type Projection,
  projectionFromSnapshot,
  replaceAgentStatuses,
  replaceHostAgents,
  replaceHostJobsSummary,
  replaceTerminalCommands,
  replaceTerminalDirectories,
  updateAgentStatus,
} from "./model";
import { nativeEnvironment } from "./native-bridge";
import {
  CONTROL_DEADLINE_MS,
  ControlHeartbeat,
  ProjectionSync,
  withoutLockedHosts,
} from "./projection-sync";
import { ReconnectBackoff } from "./reconnect-backoff";
import {
  observeProjectionSequence,
  recordTelemetry,
  startTelemetrySpan,
  startTransportOpen,
  type TransportOpenResult,
} from "./telemetry";
import type { VersionsSync } from "./versions";

export type ConnectionState = "connecting" | "online" | "reconnecting" | "offline";
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The Server's projection, kept current over the control connection for the current scope: the
 * connection reconnects on its own and reloads the projection when it falls behind.
 */
export function projectionConnection(
  initialSnapshot: BootstrapSnapshot | null,
  connect = true,
  identity: IdentitySync | null = null,
  installs?: { connected(): void; refreshPending(): void },
  onControlRecovery?: (since: number) => void,
  hostReady?: (daemonId: string) => boolean,
  versions?: VersionsSync,
) {
  const confirmation = { current: async (_after: number) => false };
  const sync = new ProjectionSync(
    initialSnapshot ? projectionFromSnapshot(initialSnapshot) : null,
    async () => {
      const finish = startTelemetrySpan("sync.snapshot_reload");
      try {
        const snapshot = await api.bootstrap();
        finish({ tags: { result: "loaded" }, values: { sequence: snapshot.sequence } });
        return snapshot;
      } catch (reason) {
        finish({ tags: { result: "failed" } });
        throw reason;
      }
    },
    (after) => confirmation.current(after),
    () => recordTelemetry("sync.projection_lag"),
  );
  const projection = signal(sync.get());
  onCleanup(sync.subscribe(() => projection.set(sync.get())));
  const connectionState = signal<ConnectionState>(connect ? "connecting" : "online");
  const setConnection = (state: ConnectionState) => connectionState.set(state);
  const errorState = signal<string | null>(null);
  const setError = (message: string | null) => errorState.set(message);
  effect(() => {
    const current = projection();
    if (current) observeProjectionSequence(current.sequence);
  });
  const present = (current: Projection) =>
    hostReady ? withoutLockedHosts(current, hostReady) : current;
  /** Reads the snapshot. A read for news from the Server starts after any read already in
   * flight, which may have begun too early to hold it. */
  const reload = async (news = false) => {
    const next = await (news ? sync.refresh() : sync.reload());
    setError(null);
    return present(next);
  };

  if (connect) {
    // A sealed report can arrive before its corresponding public Pane status.
    const reportedTasks = new Map<
      string,
      Record<string, NonNullable<AgentPaneStatus["backgroundTasks"]>>
    >();
    const applyReportedTasks = (status: AgentPaneStatus): AgentPaneStatus => {
      for (const tasks of reportedTasks.values()) {
        if (tasks[status.paneId]) return { ...status, backgroundTasks: tasks[status.paneId] };
      }
      return status;
    };
    let stopped = false;
    let active = true;
    let checking: string | null = null;
    let socket: ControlSocket | null = null;
    let nativeCarrier = false;
    let carrierAttempts = 0;
    let heartbeat: ControlHeartbeat | null = null;
    /** Confirmations sent on the current socket, by nonce, waiting for their pong. */
    const confirming = new Map<string, (answered: boolean) => void>();
    let welcomed = false;
    let helloTimer: number | undefined;
    let connectTimer: number | undefined;
    let reconnectTimer: number | undefined;
    /** Ends the open timing of the current attempt; a no-op once it has opened. */
    let endOpen: (result: TransportOpenResult) => void = () => {};
    let connectedAt: number | null = null;
    let disconnectedAt: number | null = null;
    let attempt = 0;
    let generation = 0;
    const backoff = new ReconnectBackoff(500, 10_000);
    const resume = new ResumeConnectWindow();
    const clear = () => {
      heartbeat?.stop();
      heartbeat = null;
      welcomed = false;
      for (const answered of confirming.values()) answered(false);
      confirming.clear();
      endOpen("abandoned");
      window.clearTimeout(helloTimer);
      window.clearTimeout(connectTimer);
      window.clearTimeout(reconnectTimer);
    };
    const recover = (immediate = false) => {
      if (stopped) return;
      clear();
      generation += 1;
      checking = null;
      const previous = socket;
      socket = null;
      previous?.close();
      disconnectedAt ??= performance.now();
      setConnection(navigator.onLine === false ? "offline" : "reconnecting");
      if (!active) return;
      if (immediate) void open();
      else reconnectTimer = window.setTimeout(open, backoff.next());
    };
    async function open() {
      if (stopped || !active) return;
      const opening = ++generation;
      if (!sync.get()) {
        try {
          await reload();
        } catch (reason) {
          if (!stopped) {
            setError(messageOf(reason));
            recover();
          }
          return;
        }
      }
      if (stopped || !active || opening !== generation) return;
      // Replacing JS WebSockets cannot clear a wedged WKWebView connection pool.
      // Escalate after three failed handshakes, without reloading drafts or pane state.
      if (carrierAttempts >= 3 && navigator.onLine !== false) {
        // An unresponsive bridge must not suspend the ordinary reconnect loop.
        let lookupTimer: number | undefined;
        const environment = await Promise.race([
          nativeEnvironment().catch(() => null),
          new Promise<null>((resolve) => {
            lookupTimer = window.setTimeout(() => resolve(null), 1_000);
          }),
        ]);
        window.clearTimeout(lookupTimer);
        if (stopped || !active || opening !== generation) return;
        if (
          environment?.platform === "macos" &&
          environment.capabilities.includes("controlSocketV1")
        ) {
          nativeCarrier = !nativeCarrier;
          carrierAttempts = 0;
          recordTelemetry("sync.transport_fallback", {
            tags: { route: nativeCarrier ? "native" : "websocket" },
            values: { attempts: attempt },
          });
        }
      }
      attempt += 1;
      carrierAttempts += 1;
      const started = performance.now();
      setConnection(sync.get()?.sequence ? "reconnecting" : "connecting");
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const ws: ControlSocket = nativeCarrier
        ? new NativeControlSocket()
        : new WebSocket(withLanguage(new URL(`${protocol}//${window.location.host}/ws/client`)));
      const route = nativeCarrier ? "native" : "websocket";
      socket = ws;
      const endAttempt = startTransportOpen("control", route);
      endOpen = endAttempt;
      const current = () => !stopped && socket === ws;
      const resumeDeadline = resume.deadline();
      // Only an unopened attempt is abandoned early; a hello awaiting its welcome keeps the
      // full deadline.
      if (resumeDeadline !== null)
        connectTimer = window.setTimeout(() => {
          if (current() && ws.readyState === WebSocket.CONNECTING) {
            endAttempt("timeout");
            recordTelemetry("sync.hello_timeout", {
              tags: { route, deadline: "resume" },
              values: { readyState: ws.readyState },
            });
            recover(true);
          }
        }, resumeDeadline);
      helloTimer = window.setTimeout(() => {
        if (current()) {
          endAttempt("timeout");
          recordTelemetry("sync.hello_timeout", {
            tags: { route, deadline: "normal" },
            values: { readyState: ws.readyState },
          });
          recover();
        }
      }, CONTROL_DEADLINE_MS);
      heartbeat = new ControlHeartbeat(
        (nonce, afterSequence) => {
          if (current() && ws.readyState === WebSocket.OPEN) {
            if (afterSequence !== undefined) checking = nonce;
            ws.send(JSON.stringify({ type: "ping", nonce, afterSequence }));
          }
        },
        () => {
          if (current()) {
            recordTelemetry("sync.heartbeat_timeout");
            recover();
          }
        },
      );
      ws.onopen = () => {
        if (!current()) return;
        endAttempt("open");
        ws.send(
          JSON.stringify({
            type: "hello",
            clientId: clientId(),
            versions: { minimum: PROTOCOL_MAJOR, maximum: PROTOCOL_MAJOR },
            capabilities: [],
            resumeAfter: sync.get()?.sequence ?? 0,
          }),
        );
      };
      let runtimeMessages = Promise.resolve();
      ws.onmessage = (event) => {
        if (!current()) return;
        let message: ServerMessage;
        try {
          const value: unknown = JSON.parse(String(event.data));
          if (!validateServerMessage(value)) throw new Error(text("shell.sync.badMessage"));
          message = value as ServerMessage;
        } catch (reason) {
          setError(messageOf(reason));
          recover();
          return;
        }
        if (message.type === "welcome") {
          if (message.protocolMajor !== PROTOCOL_MAJOR) {
            setError(text("shell.sync.protocolMismatch"));
            recover();
            return;
          }
          window.clearTimeout(helloTimer);
          welcomed = true;
          heartbeat?.start();
          // Titles that changed while disconnected are not replayed, so read them again.
          identity?.connected();
          installs?.connected();
          versions?.connected();
          // Conversation changes made while disconnected are not replayed either.
          reloadConversations();
          const sequence = message.sequence;
          void sync
            .ensureSequence(sequence)
            .then(() => {
              if (!current()) return;
              const now = performance.now();
              recordTelemetry("sync.socket_connect", {
                durationMs: now - started,
                values: { attempt, sequence },
                tags: { kind: disconnectedAt === null ? "initial" : "reconnect", route },
              });
              if (disconnectedAt !== null) {
                const lostAt = disconnectedAt;
                recordTelemetry("sync.socket_recovered", {
                  durationMs: now - lostAt,
                  values: { attempts: attempt },
                });
                onControlRecovery?.(lostAt);
                hostKeysChanged(null);
              }
              disconnectedAt = null;
              connectedAt = now;
              attempt = 0;
              carrierAttempts = 0;
              backoff.reset();
              resume.end();
              setError(null);
              setConnection("online");
            })
            .catch((reason) => {
              if (current()) {
                setError(messageOf(reason));
                recover();
              }
            });
        } else if (message.type === "hostKeysChanged") {
          hostKeysChanged(message.daemonId);
        } else if (message.type === "pong") {
          if (checking === message.nonce) checking = null;
          confirming.get(message.nonce)?.(true);
          confirming.delete(message.nonce);
          heartbeat?.pong(message.nonce);
        } else if (message.type === "changeBatch") {
          const started = performance.now();
          try {
            sync.apply(message.batch);
            recordTelemetry("sync.batch_apply", {
              durationMs: performance.now() - started,
              values: {
                changes: message.batch.changes.length,
                sequence: sync.get()?.sequence ?? 0,
              },
            });
          } catch {
            recordTelemetry("sync.sequence_gap", {
              values: { current: sync.get()?.sequence ?? 0, received: message.batch.sequence },
            });
            recover();
            void reload(true).catch((reason) => {
              if (!stopped) setError(messageOf(reason));
            });
          }
        } else if (message.type === "sealedRuntime") {
          const { daemonId, sealed } = message;
          runtimeMessages = runtimeMessages
            .then(async () => {
              const { openSealedRuntime } = await import("./e2e/runtime");
              const report = await openSealedRuntime(daemonId, sealed);
              const state = sync.get();
              if (!current() || !state) return;
              switch (report.purpose) {
                case "runtime.terminalCommands":
                  sync.update(replaceTerminalCommands(state, daemonId, report.clear));
                  break;
                case "runtime.terminalDirectories":
                  sync.update(replaceTerminalDirectories(state, daemonId, report.clear));
                  break;
                case "runtime.hostAgents":
                  sync.update(replaceHostAgents(state, daemonId, report.clear));
                  break;
                case "runtime.conversation":
                  receiveConversationEvent(daemonId, report.clear);
                  break;
                case "runtime.backgroundTasks": {
                  const paneIds = new Set(
                    Object.values(state.tabs)
                      .filter((tab) => state.workspaces[tab.workspaceId]?.daemonId === daemonId)
                      .flatMap((tab) => Object.keys(tab.panes)),
                  );
                  reportedTasks.set(daemonId, report.clear);
                  let next = state;
                  for (const status of Object.values(state.agentStatuses)) {
                    if (paneIds.has(status.paneId))
                      next = updateAgentStatus(next, {
                        ...status,
                        backgroundTasks: report.clear[status.paneId] ?? [],
                      });
                  }
                  if (next !== state) sync.update(next);
                  break;
                }
              }
            })
            .catch(() => {});
        } else if (message.type === "snapshotRequired") {
          installs?.refreshPending();
          // Activity counts follow the layout.
          versions?.changed();
          recordTelemetry("sync.snapshot_required", {
            values: { sequence: message.sequence, current: sync.get()?.sequence ?? 0 },
          });
          void reload(true).catch((reason) => {
            if (current()) {
              setError(messageOf(reason));
              recover();
            }
          });
        } else if (message.type === "error") {
          setError(message.message);
          recover();
        } else if (message.type === "identitiesChanged") identity?.changed();
        else if (message.type === "pendingInstallsChanged") installs?.refreshPending();
        else if (message.type === "versionsChanged") versions?.changed();
        else if (message.type === "daemonStatus") {
          recordTelemetry("sync.daemon_status", { tags: { status: message.status } });
          sync.hostStatus(message);
        } else {
          const state = sync.get();
          if (!state) return;
          if (message.type === "agentStatuses")
            sync.update(replaceAgentStatuses(state, message.statuses.map(applyReportedTasks)));
          else if (message.type === "agentStatus")
            sync.update(updateAgentStatus(state, applyReportedTasks(message.status)));
          else if (message.type === "hostJobsSummary")
            sync.update(replaceHostJobsSummary(state, message.daemonId, message.summary));
        }
      };
      ws.onclose = (event) => {
        if (!current()) return;
        endAttempt("error");
        recordTelemetry("sync.socket_disconnect", {
          ...(connectedAt === null ? {} : { durationMs: performance.now() - connectedAt }),
          tags: {
            clean: event?.wasClean ?? false,
            code: event?.code ?? 0,
            intentional: false,
            route,
          },
        });
        connectedAt = null;
        recover();
      };
      ws.onerror = () => {
        if (current()) {
          endAttempt("error");
          recordTelemetry("sync.socket_error", { tags: { route } });
          recover();
        }
      };
    }
    const wake = () => {
      if (!active || document.visibilityState === "hidden" || stopped) return;
      if (socket?.readyState === WebSocket.OPEN) {
        const current = sync.get();
        if (connectionState.peek() === "online" && current) {
          if (!checking) heartbeat?.ping(current.sequence);
          return;
        }
        heartbeat?.ping();
      }
      if (!socket || socket.readyState > WebSocket.OPEN) {
        backoff.reset();
        recover(true);
      }
      void reload().catch((reason) => {
        if (!stopped) setError(messageOf(reason));
      });
    };
    const activity = watchConnectionActivity((next, cause) => {
      if (cause === "network") {
        // A network return retries at once; an offline hint leaves the reconnect loop running.
        if (next && activity.online) {
          backoff.reset();
          carrierAttempts = 0;
          wake();
        }
        return;
      }
      active = next;
      if (!active) {
        resume.end();
        recover();
      } else {
        if (activity.android) resume.start();
        backoff.reset();
        carrierAttempts = 0;
        wake();
      }
    });
    active = activity.active;
    // The Server answers a check on the socket that carries its batches, after sending every
    // batch newer than `after`; a socket closing first answers nothing.
    confirmation.current = (after) => {
      const ws = socket;
      if (!welcomed || !ws || ws.readyState !== WebSocket.OPEN) return Promise.resolve(false);
      const nonce = crypto.randomUUID();
      ws.send(JSON.stringify({ type: "ping", nonce, afterSequence: after }));
      return new Promise((resolve) => confirming.set(nonce, resolve));
    };
    window.addEventListener("focus", wake);
    document.addEventListener("visibilitychange", wake);
    void open();
    onCleanup(() => {
      stopped = true;
      confirmation.current = async () => false;
      clear();
      socket?.close();
      activity.dispose();
      window.removeEventListener("focus", wake);
      document.removeEventListener("visibilitychange", wake);
    });
  }
  const visibleProjection = computed(() => {
    const current = projection();
    return current ? present(current) : null;
  });
  return {
    projection: visibleProjection as Accessor<Projection | null>,
    connection: connectionState as Accessor<ConnectionState>,
    error: errorState as Accessor<string | null>,
    reload,
    sync,
  };
}
