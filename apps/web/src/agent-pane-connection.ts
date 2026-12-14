import { agentText } from "@stoa/agent-core/agent-text";
import type { PaneLink } from "@stoa/agent-core/pane-model";
import type { PaneAttachmentRef } from "@stoa/agent-core/services";
import type { ConversationController, ConversationTransport } from "@/agent";
import { reportAgentRequest } from "./access-activity";
import { deferDirectAgent, openAgentSocket } from "./agent-direct";
import {
  AgentChannelLost,
  AgentCommandRejected,
  AgentMessageReceipt,
  receiptText,
} from "./agent-message-receipt";
import {
  AGENT_CONNECT_TIMEOUT_MS,
  type AgentSocket,
  agentMessage,
  createSharedAgentRelay,
} from "./agent-relay";
import { restoreSnapshot, type SnapshotBase } from "./agent-snapshot-delta";
import { AgentTransferAssembler } from "./agent-transfer";
import {
  type UploadChannel,
  type UploadCommand,
  type UploadInput,
  uploadAttachment,
} from "./agent-upload";
import { watchConnectionActivity } from "./connection-activity";
import { openPreviewImage, rememberPreview } from "./e2e/preview";
import type {
  AgentClientMessage,
  AgentProviderAction,
} from "./generated/v3-agent-client-message.schema";
import type {
  AgentAttachment,
  AgentCommandRefusal,
  AgentDaemonMessage,
  AgentProviderActionResult,
  AgentTurnState,
} from "./generated/v3-agent-daemon-message.schema";
import { hostDownloadUrl, startHostDownload } from "./host-files";
import { hostKeyRequired, hostReady } from "./host-operations";
import { text } from "./i18n/text";
import { uuidV7 } from "./ids";
import { reloadRequired, requireCompatibleServer, WebReloadRequired } from "./protocol-guard";
import { ReconnectBackoff } from "./reconnect-backoff";
import { errorFingerprint, recordTelemetry, startTelemetrySpan } from "./telemetry";
import { lastReadHostUpdateNote } from "./versions";

const AGENT_TRANSFER_INACTIVITY_TIMEOUT_MS = 10_000;
/** A running turn with no runtime message for this long is reported as `agent.stall`. */
const AGENT_STALL_MS = 10_000;

type AgentCommand = Omit<
  AgentClientMessage,
  "paneId" | "attachmentId" | "operationId" | "sequence"
>;
type SnapshotMessage = Extract<AgentDaemonMessage, { type: "snapshot" }>;

export interface AgentPaneConnectionOptions {
  paneId: string;
  daemonId?: string;
  provider: string;
  /** The Pane's conversation: it takes the Host's snapshots and runtime events, gets its client
   * while the socket is open, and its model holds how the channel stands. */
  conversation: Pick<ConversationController, "snapshot" | "event" | "setConnected" | "model">;
  connectSocket?: typeof openAgentSocket;
  /** When the Pane mounted; `agent.ready` and `agent.painted` measure from it. */
  mountedAt?: number;
  /** Reachability: true after each authoritative snapshot, false when the channel is lost. */
  connected?(ready: boolean): void;
  /** Reports a Stoa-owned failure, such as a rejected command, in the Pane. */
  notify(cause: unknown): void;
  /** The Host opened a Pane from this conversation: a subagent projection or a fork. */
  opened(paneId: string): void;
  /** Where this client fetches a download the Host prepared; the device's Host route otherwise. */
  downloadUrl?(sessionId: string): string;
  /** Tell the Server which device asked for work, so it gets the turn's notifications. A share
   * link's guest has no device; the Server notes its requests itself. */
  reportsRequests?: boolean;
}

/** An Agent Pane's logical channel: it attaches and resumes the runtime stream, reassembles
 * transfers, validates stream positions and settles command receipts, reconnecting with
 * backoff until closed. How the channel stands (socket, readiness, runtime state, metadata and
 * errors) goes into the Pane's model. Only the Host send is replayed after a disconnect, with its
 * original operation ID; an upload asks for its stored offset, and other commands fail with the
 * channel. */
export class AgentPaneConnection
  implements
    Pick<
      ConversationTransport,
      "call" | "uploadFile" | "openSubagent" | "forkAgent" | "attachmentUrl" | "downloadPath"
    >
{
  private readonly relay = createSharedAgentRelay();
  private socket: AgentSocket | null = null;
  private attachmentId = "";
  private operationSequence = 0;
  private streamEpoch: string | null = null;
  private runtimeSequence = 0;
  private snapshotBase?: SnapshotBase;
  private disposed = false;
  private reconnectTimer?: number;
  private activity?: ReturnType<typeof watchConnectionActivity>;
  private readonly reconnectBackoff = new ReconnectBackoff(500, 10_000);
  private readonly transfers = new AgentTransferAssembler();
  private readonly transferStarted = new Map<string, number>();
  private readonly mountedAt: number;
  private firstSnapshotReceived = false;
  private disconnectedAt: number | null = null;
  private socketConnectedAt: number | null = null;
  /** Set when the user sends a message; cleared by the first runtime message that follows. */
  private awaitingActivitySince: number | null = null;
  /** Last runtime message time, used to detect a running turn that shows nothing for a while. */
  private lastRuntimeActivityAt: number | null = null;
  private messageChannelReady = false;
  /** Uploads waiting for the next authoritative snapshot. */
  private readonly readyWaiters = new Set<{ resolve(): void; reject(error: Error): void }>();
  private readonly messageReceipts = new Map<string, AgentMessageReceipt>();
  /** State reports that the runtime is not recovering, for refusals that arrive after one. */
  private recoveries = 0;
  /** Settles a waiting command: null once the Host accepts it, or why it failed. */
  private readonly receipts = new Map<
    string,
    { settle: (error: Error | null, offset?: number) => void; notify: boolean }
  >();
  private readonly readyUploads = new Map<
    string,
    { resolve: (attachment: AgentAttachment) => void; reject: (error: Error) => void }
  >();
  private readonly actionResults = new Map<string, (result: AgentProviderActionResult) => void>();
  /** Download URLs of the Pane's attachments; their sessions end with this Daemon connection. */
  private readonly attachmentUrls = new Map<string, Promise<string>>();

  constructor(private readonly options: AgentPaneConnectionOptions) {
    this.mountedAt = options.mountedAt ?? performance.now();
  }

  start() {
    if (this.disposed || this.socket) return;
    this.activity ??= watchConnectionActivity((active, cause) => {
      if (cause === "network" && !this.activity?.online) return;
      window.clearTimeout(this.reconnectTimer);
      if (active) {
        this.reconnectBackoff.reset();
        if (!this.socket || this.socket.readyState === WebSocket.CLOSED) this.connect();
      }
    });
    this.connect();
  }

  close() {
    this.disposed = true;
    this.activity?.dispose();
    if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer);
    this.socket?.close();
    this.relay.dispose();
    this.releaseAttachmentUrls();
    for (const receipt of this.messageReceipts.values()) receipt.cancel();
    this.messageReceipts.clear();
    for (const waiter of [...this.readyWaiters])
      waiter.reject(new Error(text("connection.errors.hostLostDraftKept")));
  }

  private releaseAttachmentUrls() {
    for (const pending of this.attachmentUrls.values()) {
      void pending.then(
        (url) => URL.revokeObjectURL(url),
        () => {},
      );
    }
    this.attachmentUrls.clear();
  }

  /** The original conversation's provider call; the Host send resolves without a value. */
  async call(method: string, args: unknown[]) {
    const result = await this.providerActionResult({ type: "provider", method, args });
    // A durable replay returns the saved receipt without repeating the action payload.
    // the Host's sendAgentMessage contract is void; no synthetic provider response is needed.
    if (method === "send") return;
    if (result?.type !== "provider")
      throw new Error(text("connection.errors.invalidConversationResponse"));
    return result.value;
  }

  uploadFile(input: UploadInput) {
    return uploadAttachment(this.uploadChannel, input);
  }

  /** Uploads wait for the authoritative snapshot, as the Host send does. */
  private readonly uploadChannel: UploadChannel = {
    whenReady: (signal) => this.whenReady(signal),
    send: (command, signal) =>
      command.type === "uploadComplete"
        ? this.completeUpload(command, signal)
        : this.request(command, undefined, signal),
  };

  async openSubagent(id: string) {
    await this.request({ type: "openSubagent", subagentId: id });
  }

  /** Where the client reads one of the Pane's attachments, such as an image sent earlier, or an
   * image a user message sent, from the agent's native record (Stoa patch 0037). */
  attachmentUrl(attachment: PaneAttachmentRef) {
    const key = JSON.stringify(attachment);
    let url = this.attachmentUrls.get(key);
    if (!url) {
      const { daemonId, downloadUrl } = this.options;
      url = (async () => {
        if (!daemonId && !downloadUrl) throw new Error(text("connection.errors.paneHostUnknown"));
        // Background thumbnail/viewer reads handle failure inline rather than raising a Pane toast.
        const result = await this.providerActionResult(
          { type: "provider", method: "attachmentDownload", args: [attachment, true] },
          false,
        );
        if (result?.type !== "provider")
          throw new Error(text("connection.errors.invalidConversationResponse"));
        const session = result.value as { sessionId: string };
        const url = downloadUrl
          ? downloadUrl(session.sessionId)
          : hostDownloadUrl(daemonId as string, session.sessionId);
        return openPreviewImage(url, rememberPreview(url, result.value));
      })();
      this.attachmentUrls.set(key, url);
      url.catch(() => this.attachmentUrls.delete(key));
    }
    return url;
  }

  /** Saves a Host file a link in the conversation names; the Host opens the download for this Pane. */
  async downloadPath({
    cwd,
    path,
    report,
  }: Parameters<NonNullable<ConversationTransport["downloadPath"]>>[0]) {
    const { daemonId } = this.options;
    if (!daemonId) throw new Error(text("connection.errors.paneHostUnknown"));
    const result = await this.providerActionResult({
      type: "provider",
      method: "downloadFile",
      args: [{ cwd, path }],
    });
    if (result?.type !== "provider")
      throw new Error(text("connection.errors.invalidConversationResponse"));
    const session = result.value as { sessionId: string; fileName: string };
    await startHostDownload({
      daemonId,
      sessionId: session.sessionId,
      fileName: session.fileName,
      report,
    });
  }

  async forkAgent({
    boundary,
    placement,
  }: Parameters<NonNullable<ConversationTransport["forkAgent"]>>[0]) {
    await this.request(
      { type: "forkAgent", boundary, placement },
      undefined,
      undefined,
      true,
      90_000,
    );
  }

  private connect() {
    if (this.disposed || reloadRequired() || this.activity?.active === false) return;
    window.clearTimeout(this.reconnectTimer);
    const { paneId, daemonId, provider, connectSocket = openAgentSocket } = this.options;
    if (daemonId && !hostReady(daemonId)) return;
    this.messageChannelReady = false;
    let waitingForAttachResponse = true;
    let hasConnectionSnapshot = false;
    let reattachNow = false;
    // After an attach error: whether the Pane's session was coming back since, so that the
    // unavailable state it ends in may differ from the one this attach was refused with.
    let recoveringSinceError = false;
    let attachWatchdog: number | undefined;
    const attemptStarted = performance.now();
    // A new channel identity also rejects in-flight replies from its previous attachment.
    this.attachmentId = crypto.randomUUID();
    const ws = connectSocket(paneId, this.attachmentId, daemonId, this.relay);
    this.socket = ws;
    const clearAttachWatchdog = () => {
      if (attachWatchdog !== undefined) window.clearTimeout(attachWatchdog);
      attachWatchdog = undefined;
    };
    const armAttachWatchdog = (delay: number, phase: "response" | "transfer") => {
      clearAttachWatchdog();
      attachWatchdog = window.setTimeout(() => {
        recordTelemetry("agent.attach_timeout", {
          tags: {
            provider,
            pane: paneId,
            type: phase,
            trace: this.attachmentId,
            route: ws.route ?? "shared",
          },
        });
        if (phase === "response" && this.socketConnectedAt !== null)
          ws.close({ responseTimeoutSince: this.socketConnectedAt });
        else ws.close();
      }, delay);
    };
    ws.addEventListener("open", () => {
      if (this.disposed || this.socket !== ws) return;
      this.socketConnectedAt = performance.now();
      recordTelemetry("agent.socket_open", {
        durationMs: this.socketConnectedAt - attemptStarted,
        tags: { provider, pane: paneId, route: ws.route ?? "shared" },
      });
      sendRaw(ws, {
        type: "attach",
        paneId,
        attachmentId: this.attachmentId,
        streamEpoch: this.streamEpoch,
        afterSequence: this.runtimeSequence,
        ...(this.snapshotBase ? { snapshotBase: this.snapshotBase.id } : {}),
      });
      // Bound the whole attempt from the first connect, including its handshake.
      armAttachWatchdog(
        Math.max(
          0,
          (ws.responseDeadline ?? this.socketConnectedAt + AGENT_CONNECT_TIMEOUT_MS) -
            this.socketConnectedAt,
        ),
        "response",
      );
      // Publishing the client can synchronously send requests for this attachment.
      this.publishSocket(true);
    });
    ws.addEventListener("message", (event) => {
      if (this.disposed || this.socket !== ws || ws.readyState !== WebSocket.OPEN) return;
      try {
        const incoming = agentMessage(event);
        if (incoming.paneId !== paneId) return;
        if (waitingForAttachResponse && incoming.type === "snapshot")
          armAttachWatchdog(AGENT_TRANSFER_INACTIVITY_TIMEOUT_MS, "transfer");
        else if (waitingForAttachResponse && incoming.type === "error") {
          waitingForAttachResponse = false;
          recoveringSinceError = incoming.code === "agent_recovering";
          clearAttachWatchdog();
          this.reconnectBackoff.reset();
        }
        if (incoming.type === "snapshot" && !this.transferStarted.has(incoming.transferId)) {
          this.transferStarted.set(incoming.transferId, performance.now());
        }
        const message = this.transfers.accept(incoming);
        if (!message) return;
        if (message.type === "snapshot") {
          if (waitingForAttachResponse && this.socketConnectedAt !== null) {
            recordTelemetry("agent.attach", {
              durationMs: performance.now() - this.socketConnectedAt,
              values: { items: message.snapshot.items.length },
              tags: {
                provider,
                pane: paneId,
                route: ws.route ?? "shared",
                trace: this.attachmentId,
              },
            });
          }
          waitingForAttachResponse = false;
          hasConnectionSnapshot = true;
          clearAttachWatchdog();
          this.applySnapshot(ws, incoming, message);
        } else if (isRuntimeStreamEvent(message)) {
          // Every event on the runtime stream advances its sequence, including event types
          // this client does not read (older and newer Daemons emit different ones).
          // The Server subscribes this attachment before the Daemon answers attach,
          // so an already-running Pane can broadcast updates before its snapshot.
          // That snapshot includes those updates, and its chunks are sent contiguously.
          // Validate deltas only after this connection has an authoritative baseline;
          // otherwise normal activity or recovery broadcasts after an attach error would
          // trigger false stream gaps and reconnect indefinitely.
          if (waitingForAttachResponse) return;
          if (!hasConnectionSnapshot) {
            if (message.type === "runtimeMetadataUpdated") {
              this.link({ metadata: message.metadata });
              return;
            }
            // A recovery that ended, in a usable state or another reason it cannot be used,
            // is read by attaching again; the refusal this attach got is not news.
            const state =
              message.type === "statusSnapshot" || message.type === "turnState"
                ? message.state
                : undefined;
            if (state === "recovering") recoveringSinceError = true;
            const recovered =
              message.type === "provider" ||
              (state !== undefined &&
                state !== "recovering" &&
                (state !== "unavailable" || recoveringSinceError));
            if (recovered) {
              reattachNow = true;
              this.reconnectBackoff.reset();
              ws.close();
            }
            return;
          }
          this.applyRuntimeEvent(ws, message);
        } else {
          this.receive(message);
        }
      } catch (error) {
        this.snapshotBase = undefined;
        recordTelemetry("agent.event_error", {
          tags: { pane: paneId, provider, ...errorFingerprint(error) },
        });
        this.link({ error: text("connection.errors.invalidAgentEvent"), errorCode: null });
        ws.close();
      }
    });
    ws.addEventListener("close", () => {
      if (this.socket !== ws) return;
      this.link({ ready: false });
      this.options.connected?.(false);
      this.messageChannelReady = false;

      clearAttachWatchdog();
      const now = performance.now();
      this.disconnectedAt ??= now;
      recordTelemetry("agent.socket_disconnect", {
        ...(this.socketConnectedAt === null ? {} : { durationMs: now - this.socketConnectedAt }),
        tags: { provider, pane: paneId, intentional: this.disposed },
      });
      this.socketConnectedAt = null;
      if (
        !this.disposed &&
        this.lastRuntimeActivityAt !== null &&
        this.runtimeState === "running" &&
        now - this.lastRuntimeActivityAt >= AGENT_STALL_MS
      ) {
        recordTelemetry("agent.stall", {
          durationMs: now - this.lastRuntimeActivityAt,
          tags: { provider, pane: paneId, reason: "disconnected" },
        });
      }
      this.lastRuntimeActivityAt = null;
      this.awaitingActivitySince = null;
      this.transferStarted.clear();
      this.transfers.reset();
      this.releaseAttachmentUrls();
      this.publishSocket(false);
      const disconnected = new AgentChannelLost(text("connection.errors.hostLostDraftKept"));
      for (const receipt of this.receipts.values()) receipt.settle(disconnected);
      this.receipts.clear();
      for (const pending of this.readyUploads.values()) pending.reject(disconnected);
      this.readyUploads.clear();
      if (reloadRequired()) {
        for (const receipt of this.messageReceipts.values()) receipt.cancel();
        for (const waiter of [...this.readyWaiters]) waiter.reject(new WebReloadRequired());
        return;
      }
      if (this.disposed) return;
      this.link({ state: "recovering" });
      if (this.activity?.active === false) return;
      if (ws.route === "loopback" && ws.closeReason !== "suspended") deferDirectAgent(daemonId);
      const transportClosed = ws.closeReason === "transport" || ws.closeReason === "suspended";
      if (transportClosed) this.reconnectBackoff.reset();
      this.reconnectTimer = window.setTimeout(
        () => this.connect(),
        transportClosed || reattachNow || ws.route === "loopback"
          ? 0
          : this.reconnectBackoff.next(),
      );
    });
  }

  /** An assembled snapshot is the connection's authoritative baseline. */
  private applySnapshot(ws: AgentSocket, incoming: AgentDaemonMessage, message: SnapshotMessage) {
    const { paneId, provider } = this.options;
    const now = performance.now();
    const transferStart = this.transferStarted.get(message.transferId);
    this.transferStarted.delete(message.transferId);
    recordTelemetry("agent.transfer", {
      ...(transferStart === undefined ? {} : { durationMs: now - transferStart }),
      values: {
        chunks: incoming.type === "snapshot" ? incoming.chunkCount : 1,
        items: message.snapshot.items.length,
      },
      tags: {
        type: "snapshot",
        provider,
        pane: paneId,
        format:
          typeof message.snapshot.providerState === "object" &&
          message.snapshot.providerState !== null &&
          "stoaSnapshotDelta" in message.snapshot.providerState
            ? "delta"
            : "full",
      },
    });
    if (!this.firstSnapshotReceived) {
      this.firstSnapshotReceived = true;
      recordTelemetry("agent.ready", {
        durationMs: now - this.mountedAt,
        values: { items: message.snapshot.items.length },
        tags: { provider, pane: paneId, route: ws.route ?? "shared" },
      });
      window.requestAnimationFrame(() => {
        if (!this.disposed)
          recordTelemetry("agent.painted", {
            durationMs: performance.now() - this.mountedAt,
            tags: { provider, pane: paneId },
          });
      });
    }
    if (this.disconnectedAt !== null) {
      recordTelemetry("agent.socket_recovered", {
        durationMs: now - this.disconnectedAt,
        tags: { provider, pane: paneId },
      });
      this.disconnectedAt = null;
    }
    this.reconnectBackoff.reset();
    if (!message.snapshot.providerState) throw new Error(text("connection.errors.updateHost"));
    const state = restoreSnapshot(message.snapshot.providerState, this.snapshotBase);
    this.options.conversation.snapshot(state);
    this.snapshotBase = { id: message.transferId, state };
    this.streamEpoch = message.snapshot.streamEpoch;
    this.runtimeSequence = message.snapshot.runtimeSequence;
    this.link({
      ready: true,
      state: message.snapshot.state,
      metadata: message.snapshot.metadata ?? { provider: "" },
      error: null,
      errorCode: null,
    });
    this.options.connected?.(true);
    this.messageChannelReady = true;
    for (const receipt of this.messageReceipts.values()) receipt.resume();
    for (const waiter of [...this.readyWaiters]) waiter.resolve();
  }

  /** A runtime stream event after the baseline; any gap in its position forces recovery. */
  private applyRuntimeEvent(ws: AgentSocket, message: RuntimeStreamEvent) {
    const { paneId, provider } = this.options;
    if (
      this.streamEpoch !== message.streamEpoch ||
      message.runtimeSequence !== this.runtimeSequence + 1
    ) {
      this.snapshotBase = undefined;
      recordTelemetry("agent.stream_gap", {
        values: {
          expected: this.runtimeSequence + 1,
          received: message.runtimeSequence,
        },
        tags: {
          pane: paneId,
          provider,
          type: message.type,
          epochChanged: this.streamEpoch !== message.streamEpoch,
        },
      });
      this.link({ state: "recovering" });
      ws.close();
      return;
    }
    // Status replays share this sequence even though only live turnState events
    // change the conversation state. Ignoring them invents a gap on the next event.
    this.runtimeSequence = message.runtimeSequence;
    const activity = runtimeActivity(message);
    if (activity) {
      const now = performance.now();
      if (this.awaitingActivitySince !== null) {
        recordTelemetry("agent.first_activity", {
          durationMs: now - this.awaitingActivitySince,
          tags: { provider, pane: paneId, type: activity.type },
        });
        this.awaitingActivitySince = null;
      }
      if (
        this.lastRuntimeActivityAt !== null &&
        this.runtimeState === "running" &&
        now - this.lastRuntimeActivityAt >= AGENT_STALL_MS
      ) {
        recordTelemetry("agent.stall", {
          durationMs: now - this.lastRuntimeActivityAt,
          tags: {
            provider,
            pane: paneId,
            reason: activity.ended ? "ended" : "resumed",
          },
        });
      }
      this.lastRuntimeActivityAt = now;
    }
    if (message.type === "provider") {
      this.options.conversation.event(message.envelope);
    } else if (message.type === "turnState") {
      this.link({ state: message.state });
    } else if (message.type === "runtimeMetadataUpdated") {
      this.link({ metadata: message.metadata });
    }
    // A recovery that ended, usable or not, answers a send it refused: sent again, the Host takes
    // it, refuses it for good (history unavailable) or says it still recovers.
    if (
      (message.type === "turnState" || message.type === "statusSnapshot") &&
      message.state !== "recovering"
    ) {
      this.recoveries += 1;
      for (const receipt of this.messageReceipts.values()) receipt.recovered();
    }
  }

  /** Replies and Host reports outside the runtime stream. */
  private receive(message: AgentDaemonMessage) {
    if (message.type === "attachmentReady") {
      this.readyUploads.get(message.operationId)?.resolve(message.attachment);
      this.readyUploads.delete(message.operationId);
    } else if (message.type === "providerActionResult") {
      this.actionResults.get(message.operationId)?.(message.result);
    } else if (message.type === "projectionCreated") {
      this.options.opened(message.projectionPaneId);
    } else if (message.type === "forkCreated") {
      this.options.opened(message.forkPaneId);
    } else if (message.type === "commandReceipt") {
      const pendingSend = this.messageReceipts.get(message.operationId);
      if (pendingSend) {
        pendingSend.receive(message.accepted, message.code);
        return;
      }
      const pending = this.receipts.get(message.operationId);
      const refusal = message.accepted ? null : this.refusal(message.code, message.refusal);
      pending?.settle(
        refusal === null ? null : new AgentCommandRejected(refusal),
        message.uploadOffset ?? undefined,
      );
      if (refusal !== null) {
        this.readyUploads.get(message.operationId)?.reject(new Error(refusal));
        this.readyUploads.delete(message.operationId);
      }
      this.receipts.delete(message.operationId);
      if (refusal !== null && pending?.notify !== false) this.options.notify(refusal);
    } else if (message.type === "error") {
      // An attach the Host refused leaves the Pane without its agent; other errors leave it as is.
      const refused =
        message.code === "agent_resume_failed" ||
        message.code === "agent_recovering" ||
        message.code === "agent_host_update_required";
      this.link({
        ...(refused ? { state: "unavailable" as const } : {}),
        // An error of no attachment reaches every device showing the Pane, each in its language.
        error: agentText(message.messageText, message.message),
        errorCode: message.code ?? null,
      });
    }
  }

  /** Writes how the channel stands into the Pane's model, where its screens read it. */
  private link(change: Partial<PaneLink>) {
    this.options.conversation.model.setLink(change);
  }

  /** The last runtime state the Host reported; a quiet turn is a stall only while it runs. */
  private get runtimeState(): AgentTurnState {
    return this.options.conversation.model.link.peek().state;
  }

  /** The socket opened or closed: the Pane's screens have its client only while it is open. */
  private publishSocket(open: boolean) {
    this.options.conversation.setConnected(open);
    this.link({ open });
  }

  /** Sends on the open socket, returning null while there is none. */
  private post(message: AgentCommand, operationId: string) {
    requireCompatibleServer();
    if (this.options.daemonId && !hostReady(this.options.daemonId)) return null;
    const ws = this.socket;
    // Inert controls prevent new interactions while hidden. An upload/submission that
    // the user already started must still be able to finish after switching tabs.
    if (!ws || ws.readyState !== WebSocket.OPEN) return null;
    this.operationSequence += 1;
    sendRaw(ws, {
      ...message,
      paneId: this.options.paneId,
      attachmentId: this.attachmentId,
      operationId,
      sequence: this.operationSequence,
    } as AgentClientMessage);
    return operationId;
  }

  /** Sends a command and resolves once the Host accepts it. the Host send waits through
   * reconnects for its receipt; other commands fail with the channel. */
  private async request(
    message: AgentCommand,
    operationId = uuidV7(),
    signal?: AbortSignal,
    notify = true,
    timeoutMs = 15_000,
  ) {
    requireCompatibleServer();
    if (this.options.daemonId && !hostReady(this.options.daemonId))
      throw new Error(hostKeyRequired);
    signal?.throwIfAborted();
    const { paneId, provider } = this.options;
    const finish = startTelemetrySpan("agent.command_receipt", {
      command: String(message.type),
      provider,
      pane: paneId,
    });
    const isSend =
      message.type === "providerAction" &&
      "action" in message &&
      (message.action as { type?: string; method?: string }).type === "provider" &&
      (message.action as { method?: string }).method === "send";
    if (isSend) {
      if (this.options.reportsRequests !== false) {
        const registered = reportAgentRequest(paneId);
        if (registered) {
          await registered;
          requireCompatibleServer();
          signal?.throwIfAborted();
          if (this.disposed) throw new Error(text("connection.errors.hostLostDraftKept"));
        }
      }
      this.awaitingActivitySince = performance.now();
      this.lastRuntimeActivityAt = this.awaitingActivitySince;
      const receipt = new AgentMessageReceipt(
        operationId,
        () => this.messageChannelReady && this.post(message, operationId) !== null,
        () => this.recoveries,
      );
      this.messageReceipts.set(operationId, receipt);
      receipt.resume();
      try {
        await receipt.result;
        finish({ tags: { result: "accepted" } });
      } catch (error) {
        this.awaitingActivitySince = null;
        finish({ tags: { result: error instanceof AgentCommandRejected ? "rejected" : "failed" } });
        throw error;
      } finally {
        this.messageReceipts.delete(operationId);
      }
      return;
    }
    const accepted = new Promise<number | undefined>((resolve, reject) =>
      this.receipts.set(operationId, {
        settle: (error, offset) => (error ? reject(error) : resolve(offset)),
        notify,
      }),
    );
    const abort = () =>
      this.receipts
        .get(operationId)
        ?.settle(
          new AgentCommandRejected(
            signal?.reason instanceof Error
              ? signal.reason.message
              : text("connection.errors.uploadCanceled"),
          ),
        );
    signal?.addEventListener("abort", abort, { once: true });
    try {
      if (!this.post(message, operationId))
        throw new AgentChannelLost(text("connection.errors.waitForHost"));
      const offset = signal ? await accepted : await withTimeout(accepted, timeoutMs);
      finish({ tags: { result: "accepted" } });
      return offset;
    } catch (error) {
      finish({ tags: { result: error instanceof AgentCommandRejected ? "rejected" : "failed" } });
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
      this.receipts.delete(operationId);
    }
  }

  /** Resolves once the channel has an authoritative snapshot; a closed connection rejects. */
  private whenReady(signal: AbortSignal) {
    if (reloadRequired()) return Promise.reject(new WebReloadRequired());
    if (this.disposed)
      return Promise.reject(new Error(text("connection.errors.hostLostDraftKept")));
    if (this.messageChannelReady) return Promise.resolve();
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

  /** The Host settles `uploadComplete` with the stored attachment, which arrives before its
   * receipt. */
  private async completeUpload(
    command: Extract<UploadCommand, { type: "uploadComplete" }>,
    signal: AbortSignal,
  ) {
    const operationId = uuidV7();
    const ready = new Promise<AgentAttachment>((resolve, reject) =>
      this.readyUploads.set(operationId, { resolve, reject }),
    );
    const abort = () =>
      this.readyUploads
        .get(operationId)
        ?.reject(new Error(text("connection.errors.uploadCanceled")));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    else if (!this.post(command, operationId))
      this.readyUploads
        .get(operationId)
        ?.reject(new AgentChannelLost(text("connection.errors.uploadHostLost")));
    try {
      return await ready;
    } finally {
      signal.removeEventListener("abort", abort);
      this.readyUploads.delete(operationId);
    }
  }

  /** A refusal as the Pane shows it. A Host that does not know a request also says how its Stoa
   * stands, since a Stoa behind the page is the usual reason. */
  private refusal(code: string | undefined, kind: AgentCommandRefusal | null | undefined): string {
    const text = receiptText(code);
    const { daemonId } = this.options;
    const unsupported = kind === "unsupportedRequest";
    const note = daemonId && unsupported ? lastReadHostUpdateNote(daemonId) : null;
    return note ? `${text}. ${note}` : text;
  }

  /** Runs a provider action whose Daemon reply carries data, returning it once accepted. */
  private async providerActionResult(action: AgentProviderAction, notify = true) {
    const operationId = uuidV7();
    let received: AgentProviderActionResult | null = null;
    this.actionResults.set(operationId, (result) => {
      received = result;
    });
    try {
      await this.request({ type: "providerAction", action }, operationId, undefined, notify);
    } finally {
      this.actionResults.delete(operationId);
    }
    return received as AgentProviderActionResult | null;
  }
}

type RuntimeStreamEvent = Extract<
  AgentDaemonMessage,
  { streamEpoch: string; runtimeSequence: number }
>;

/** Runtime stream events carry the stream position; older and newer Daemons emit
 * event types this client does not read, and their position still counts. */
function isRuntimeStreamEvent(message: AgentDaemonMessage): message is RuntimeStreamEvent {
  const fields = message as { streamEpoch?: unknown; runtimeSequence?: unknown };
  return typeof fields.streamEpoch === "string" && typeof fields.runtimeSequence === "number";
}

/** Observe the upstream event's discriminant only. Its reducers and UI still consume the
 * original envelope; metadata refreshes must not hide a quiet running turn. */
function runtimeActivity(message: RuntimeStreamEvent): { type: string; ended: boolean } | null {
  if (message.type === "itemUpsert" || message.type === "turnState")
    return {
      type: message.type,
      ended: message.type === "turnState" && message.state !== "running",
    };
  if (message.type !== "provider") return null;
  const envelope = message.envelope as { event?: { type?: unknown } } | null;
  const type = envelope?.event?.type;
  switch (type) {
    case "timeline":
    case "turn_started":
    case "permission_requested":
    case "permission_resolved":
      return { type, ended: false };
    case "turn_completed":
    case "turn_failed":
    case "turn_canceled":
      return { type, ended: true };
    default:
      return null;
  }
}

function sendRaw(socket: AgentSocket, message: AgentClientMessage) {
  socket.send(JSON.stringify(message));
}

async function withTimeout<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  return await Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      window.setTimeout(() => reject(new Error(text("connection.errors.timeout"))), milliseconds),
    ),
  ]);
}
