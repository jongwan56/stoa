import { reportAgentRequest } from "./access-activity";
import { deferDirectAgent, openAgentSocket } from "./agent-direct";
import { AgentChannelLost, rejectedCommand } from "./agent-message-receipt";
import {
  AGENT_CONNECT_TIMEOUT_MS,
  type AgentSocket,
  agentMessage,
  createSharedAgentRelay,
} from "./agent-relay";
import { AgentTransferAssembler } from "./agent-transfer";
import { watchConnectionActivity } from "./connection-activity";
import type { AgentClientMessage } from "./generated/v3-agent-client-message.schema";
import { text } from "./i18n/text";
import { uuidV7 } from "./ids";
import { reloadRequired, WebReloadRequired } from "./protocol-guard";
import { ReconnectBackoff } from "./reconnect-backoff";
import { errorFingerprint, recordTelemetry, startTelemetrySpan } from "./telemetry";

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type WorkCommand = DistributiveOmit<
  Extract<AgentClientMessage, { operationId: string }>,
  "paneId" | "attachmentId" | "operationId" | "sequence"
>;
interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  cleanup(): void;
  finish(result: string): void;
  value?: unknown;
}
/** A logical channel owned by the destination Pane, without starting an agent.
 * Mutations are never replayed automatically after an ambiguous disconnect. */
export class AgentWorkConnection {
  private readonly relay = createSharedAgentRelay();
  private socket: AgentSocket | null = null;
  private attachmentId = "";
  private sequence = 0;
  private ready = false;
  private disposed = false;
  private readonly reconnectBackoff = new ReconnectBackoff(500, 10_000);
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private activity?: ReturnType<typeof watchConnectionActivity>;
  private attachTimer?: ReturnType<typeof setTimeout>;
  private readonly transfers = new AgentTransferAssembler();
  private readonly pending = new Map<string, Pending>();
  /** Callers waiting for the next `workspaceReady`. */
  private readonly readyWaiters = new Set<{ resolve(): void; reject(error: Error): void }>();
  private readonly startedAt = performance.now();
  private firstReady = false;
  private disconnectedAt: number | null = null;
  constructor(
    private readonly options: {
      paneId: string;
      daemonId?: string;
      provider?: string;
      kind?: "draft" | "file" | "files";
      connected(ready: boolean): void;
      message(message: unknown): void;
      error(cause: unknown): void;
      /** The Host answered with the Pane's agent: it is no longer a work Pane, and this
       * window's projection has yet to show that. The connection has ended. */
      replaced(): void;
      connectSocket?: typeof openAgentSocket;
    },
  ) {}
  start() {
    if (this.disposed || reloadRequired() || this.socket) return;
    this.activity ??= watchConnectionActivity((active, cause) => {
      if (cause === "network" && !this.activity?.online) return;
      clearTimeout(this.reconnectTimer);
      if (active) {
        this.reconnectBackoff.reset();
        this.start();
      }
    });
    if (!this.activity.active) return;
    clearTimeout(this.reconnectTimer);
    const { paneId, daemonId, connectSocket = openAgentSocket } = this.options;
    const attachmentId = uuidV7();
    this.attachmentId = attachmentId;
    this.sequence = 0;
    const started = performance.now();
    const ws = connectSocket(paneId, attachmentId, daemonId, this.relay);
    this.socket = ws;
    let openedAt: number | null = null;
    const tags = this.tags(ws, attachmentId);
    const current = () => !this.disposed && this.socket === ws;
    ws.addEventListener("open", () => {
      if (!current()) return;
      openedAt = performance.now();
      // Keep the first response within the connection attempt's existing deadline.
      this.attachTimer = setTimeout(
        () => {
          if (!current()) return;
          recordTelemetry("agent.attach_timeout", {
            durationMs: performance.now() - (openedAt ?? started),
            tags: { ...tags, type: "response" },
          });
          this.options.error(text("connection.errors.workScreenTimeout"));
          ws.close({ responseTimeoutSince: openedAt ?? started });
        },
        Math.max(0, (ws.responseDeadline ?? openedAt + AGENT_CONNECT_TIMEOUT_MS) - openedAt),
      );
      recordTelemetry("agent.socket_open", { durationMs: openedAt - started, tags });
      ws.send(
        JSON.stringify({
          type: "attach",
          paneId,
          attachmentId,
          afterSequence: 0,
          streamEpoch: null,
        } satisfies AgentClientMessage),
      );
    });
    ws.addEventListener("message", (event) => {
      if (!current()) return;
      try {
        const input = agentMessage(event);
        if (input.paneId !== paneId) return;
        if (
          "attachmentId" in input &&
          input.attachmentId != null &&
          input.attachmentId !== attachmentId
        )
          return;
        // An agent's snapshot means the Pane runs its agent now. Its first chunk already says so,
        // so the channel ends without waiting for the rest of a large one.
        if (input.type === "snapshot") {
          clearTimeout(this.attachTimer);
          this.close();
          this.options.replaced();
          return;
        }
        const message = this.transfers.accept(input);
        if (!message) return;
        // Any other answer to the attach ends the wait for one too. An error says why this
        // attach failed; it stays shown while the channel attaches again after the reconnect
        // backoff, as after any failed attach.
        const refused = !this.ready && message.type === "error";
        if (refused) clearTimeout(this.attachTimer);
        if (message.type === "provider") {
          const envelope = message.envelope as {
            attachmentId?: string;
            workspaceReady?: boolean;
            workspaceMessage?: unknown;
          };
          if (envelope.attachmentId !== attachmentId) return;
          if (envelope.workspaceReady && !this.ready) {
            const now = performance.now();
            recordTelemetry("agent.attach", {
              durationMs: now - (openedAt ?? started),
              tags,
            });
            if (!this.firstReady) {
              this.firstReady = true;
              recordTelemetry("agent.ready", { durationMs: now - this.startedAt, tags });
            }
            if (this.disconnectedAt !== null) {
              recordTelemetry("agent.socket_recovered", {
                durationMs: now - this.disconnectedAt,
                tags,
              });
              this.disconnectedAt = null;
            }
            clearTimeout(this.attachTimer);
            this.ready = true;
            this.reconnectBackoff.reset();
            this.options.connected(true);
            for (const waiter of [...this.readyWaiters]) waiter.resolve();
          }
          if (envelope.workspaceMessage) this.options.message(envelope.workspaceMessage);
        } else if (message.type === "providerActionResult" && message.result.type === "provider") {
          const task = this.pending.get(message.operationId);
          if (task) task.value = message.result.value;
        } else if (message.type === "attachmentReady") {
          const task = this.pending.get(message.operationId);
          if (task) task.value = message.attachment;
        } else if (message.type === "commandReceipt") {
          const task = this.pending.get(message.operationId);
          if (!task) return;
          this.pending.delete(message.operationId);
          task.cleanup();
          task.finish(message.accepted ? "accepted" : "rejected");
          if (message.accepted) task.resolve(message.uploadOffset ?? task.value);
          else task.reject(rejectedCommand(message.code));
        } else if (message.type === "error") {
          recordTelemetry("agent.error", { tags: { ...tags, type: "remote" } });
          this.options.error(message.message);
          if (refused) ws.close();
        }
      } catch (error) {
        const { kind, code } = errorFingerprint(error);
        recordTelemetry("agent.event_error", { tags: { ...tags, type: kind, code } });
        this.options.error(error);
        ws.close();
      }
    });
    ws.addEventListener("close", () => {
      if (this.socket !== ws) return;
      const now = performance.now();
      recordTelemetry("agent.socket_disconnect", {
        durationMs: now - (openedAt ?? started),
        tags: { ...tags, intentional: this.disposed },
      });
      if (!this.disposed) this.disconnectedAt ??= now;
      this.socket = null;
      this.ready = false;
      clearTimeout(this.attachTimer);
      this.transfers.reset();
      this.options.connected(false);
      this.failPending(
        new AgentChannelLost(text("connection.errors.hostLostDraftKept")),
        this.disposed ? "closed" : "disconnected",
      );
      if (reloadRequired()) {
        for (const waiter of [...this.readyWaiters]) waiter.reject(new WebReloadRequired());
        return;
      }
      if (this.disposed || this.activity?.active === false) return;
      if (ws.route === "loopback" && ws.closeReason !== "suspended") deferDirectAgent(daemonId);
      const transportClosed = ws.closeReason === "transport" || ws.closeReason === "suspended";
      if (transportClosed) this.reconnectBackoff.reset();
      this.reconnectTimer = setTimeout(
        () => this.start(),
        transportClosed ? 0 : this.reconnectBackoff.next(),
      );
    });
  }
  /** Resolves once the channel is ready for commands; a closed connection rejects. */
  whenReady(signal: AbortSignal): Promise<void> {
    if (reloadRequired()) return Promise.reject(new WebReloadRequired());
    if (this.disposed) return Promise.reject(new Error(text("connection.errors.paneClosed")));
    if (this.ready) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const settle = () => {
        this.readyWaiters.delete(waiter);
        signal.removeEventListener("abort", abort);
      };
      const waiter = {
        resolve: () => {
          settle();
          resolve();
        },
        reject: (error: Error) => {
          settle();
          reject(error);
        },
      };
      const abort = () => waiter.reject(signal.reason);
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      this.readyWaiters.add(waiter);
      signal.addEventListener("abort", abort, { once: true });
    });
  }
  command(command: WorkCommand, signal?: AbortSignal): Promise<unknown> {
    if (reloadRequired()) return Promise.reject(new WebReloadRequired());
    const ws = this.socket;
    if (!this.ready || !ws || ws.readyState !== 1)
      return Promise.reject(new AgentChannelLost(text("common.errors.hostRequired")));
    if (signal?.aborted) return Promise.reject(signal.reason);
    const end = startTelemetrySpan("agent.command_receipt", {
      ...this.tags(ws, this.attachmentId),
      command: String(command.type),
    });
    const finish = (result: string) => end({ tags: { result } });
    return new Promise((resolve, reject) => {
      const operationId = uuidV7();
      const abort = () => {
        const task = this.pending.get(operationId);
        if (!task) return;
        this.pending.delete(operationId);
        task.cleanup();
        task.finish("cancelled");
        reject(signal?.reason ?? new Error(text("connection.errors.requestCanceled")));
      };
      // Do not infer a failed mutation from silence. Close the channel and let the
      // original client report the ambiguous result instead of replaying a write.
      const timeout = setTimeout(() => {
        finish("timeout");
        ws.close();
      }, 180000);
      const cleanup = () => {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", abort);
      };
      this.pending.set(operationId, { resolve, reject, cleanup, finish });
      signal?.addEventListener("abort", abort, { once: true });
      try {
        ws.send(
          JSON.stringify({
            ...command,
            paneId: this.options.paneId,
            attachmentId: this.attachmentId,
            operationId,
            sequence: ++this.sequence,
          }),
        );
      } catch (error) {
        this.pending.delete(operationId);
        cleanup();
        finish("sendError");
        reject(error);
      }
    });
  }
  async call(method: string, args: unknown[]) {
    if (
      method === "protocol" &&
      (args[0] as { type?: string } | undefined)?.type === "create_agent_request"
    ) {
      const registered = reportAgentRequest(this.options.paneId);
      if (registered) await registered;
    }
    return this.command({ type: "providerAction", action: { type: "provider", method, args } });
  }
  private tags(ws: AgentSocket, trace: string) {
    return {
      pane: this.options.paneId,
      provider: this.options.provider ?? "unknown",
      source: "work",
      kind: this.options.kind ?? "unknown",
      route: ws.route ?? "shared",
      trace,
    };
  }
  private failPending(error: Error, result: string) {
    for (const task of this.pending.values()) {
      task.cleanup();
      task.finish(result);
      task.reject(error);
    }
    this.pending.clear();
  }
  close() {
    this.disposed = true;
    this.activity?.dispose();
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.attachTimer);
    this.socket?.close();
    this.relay.dispose();
    this.failPending(new AgentChannelLost(text("connection.errors.paneClosed")), "closed");
    for (const waiter of [...this.readyWaiters])
      waiter.reject(new Error(text("connection.errors.paneClosed")));
    this.transfers.reset();
  }
}
