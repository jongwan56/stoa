/**
 * Binds one Pane's Host connection to its model.
 *
 * The Host reports the Pane's agent in snapshots and numbered events of one record epoch; the
 * controller drops what it already has, writes the agent, its questions and approvals, its
 * subagents and its conversation into the Pane's model, and starts the Composer's next queued
 * prompt when a turn ends. The other way, it carries the client's requests to the Host through
 * the Pane's transport and gives the Pane's screens their Stoa services.
 */
import type { KeptAttachment } from "@stoa/agent-core/attachments/types";
import { clearProviderSnapshotIcons } from "@stoa/agent-core/data/provider-icons";
import type { ForkBoundary } from "@stoa/agent-core/fork-boundary";
import { followTurn, type TurnChange } from "@stoa/agent-core/live-turn";
import { encodeImagesForAgent } from "@stoa/agent-core/pane-attachments";
import { agentFromReport, promptKey } from "@stoa/agent-core/pane-snapshot";
import { sendPrompt, sendQueuedNow } from "@stoa/agent-core/prompt-actions";
import { applySubagentUpdate, replaceSubagentList } from "@stoa/agent-core/subagents";
import type { StreamItem, UserMessageItem } from "@stoa/agent-core/transcript";
import type {
  AgentTimelineFetchResult,
  HostEvent,
  HostProtocolReply,
  HostSnapshot,
  NativeSettingsChoices,
  NativeSettingsOutcome,
} from "@stoa/agent-protocol/host-wire";
import type { AgentReport, PaneRequest } from "@stoa/agent-protocol/pane-wire";
import { signal } from "@stoa/view/reactive";
import equal from "fast-deep-equal";
import { nativeImageKey, omittedImageKey } from "./attachment-store";
import { type HostUpload, StoaDaemonClient } from "./client";
import { text } from "./i18n/text";
import { setLocalServer } from "./local-files";
import { PaneEvents, turnActivity } from "./pane-events";
import { mergePaneHistory } from "./pane-history";
import { createPaneModel, type PaneModel } from "./pane-model";
import type { Agent } from "./pane-snapshot";
import type {
  AgentServices,
  ForkSessionRequest,
  PaneAttachmentRef,
  PaneReport,
  WorkScreenTarget,
} from "./services";

/** How the Pane reaches its Host and the Stoa screen around it. */
export interface ConversationTransport {
  /** Runs one of the Host's provider methods for the Pane: `send`, `protocol`, `history`… */
  call(method: string, args: unknown[]): Promise<unknown>;
  /** Stores a file on the Pane's Host. It waits for the Pane's channel, which can still be
   * reconnecting when the Composer starts the upload. */
  uploadFile?(input: {
    signal?: AbortSignal;
    fileName: string;
    mimeType: string;
    bytes: Uint8Array;
  }): Promise<{ id: string; name: string; mime: string; size: number }>;
  /** Where the client reads one of the Pane's attachments on its Host, such as a sent image. */
  attachmentUrl?(attachment: PaneAttachmentRef): Promise<string>;
  openSubagent(id: string): Promise<void>;
  /** Focuses the Pane Stoa shows for an agent, by its agent ID; see `AgentServices.openAgent`. */
  openAgent?(agentId: string): Promise<void>;
  canOpenAgent?(agentId: string): boolean;
  /** Copies this agent's native session through `boundary` into a new Root Agent Pane. */
  forkAgent?(input: NativeForkInput): Promise<void>;
  openScreen?(target: WorkScreenTarget): Promise<void>;
  openChanges?(): void;
  openFile(
    path: string,
    options?: { lineStart?: number; lineEnd?: number; directory?: boolean },
  ): void;
  notify(cause: unknown): void;
  /** Hands a Host download token to Stoa, which streams the file to the client. */
  downloadFile?(input: { token: string; fileName: string; report: PaneReport }): Promise<void>;
  /** Has the Host open a download of a file a link names and streams it to the client: an Agent
   * Pane's channel, which asks for no token first. */
  downloadPath?(input: { cwd: string; path: string; report: PaneReport }): Promise<void>;
  /** Closes this agent's Pane, ending its session. */
  closePane?(): Promise<void>;
  /** Puts the draft in this agent's Pane's place, ending its session. */
  replaceWithDraft?(target: DraftScreenTarget): Promise<void>;
}
type DraftScreenTarget = Extract<WorkScreenTarget, { kind: "draft" }>;

/** The completed turn the Fork menu chose, and where the fork opens. */
export interface NativeForkInput {
  /** Empty for a fork of the running turn. */
  boundary: Partial<ForkBoundary>;
  placement: "beside" | "workspace";
}

/** What the Pane's Host offers, as the Pane reads it. A Host leaves out what it does not offer. */
interface PaneFeatures {
  fsEntryOps: boolean;
  fsEntryDuplicate: boolean;
  workspaceFileEditing: boolean;
  /** A subagent Pane's Daemon forwards these reads to its parent's Host. */
  providerSubagents: boolean;
  providerSubagentNesting: boolean;
  projectedSubagentTimeline: boolean;
  /** The Host forks the agent's own native session. */
  nativeSessionFork: boolean;
  /** The Host can fork only from the end of the conversation, not an earlier turn. */
  nativeSessionForkTailOnly: boolean;
  /** The agent stops one subagent or background command at the user's hand. */
  taskStop: boolean;
}
const noFeatures: PaneFeatures = {
  fsEntryOps: false,
  fsEntryDuplicate: false,
  workspaceFileEditing: false,
  providerSubagents: false,
  providerSubagentNesting: false,
  projectedSubagentTimeline: false,
  nativeSessionFork: false,
  nativeSessionForkTailOnly: false,
  taskStop: false,
};
/** What a snapshot without its Pane features means: a Host older than file editing. */
const noFileFeatures = { fsEntryOps: false, fsEntryDuplicate: false, workspaceFileEditing: false };

/**
 * Requests that change the agent at the user's hand. They need the Host now, keep the Pane busy
 * while they run and report their failure in the Pane. A read's failure belongs to its caller.
 */
const userActions = new Set<PaneRequest["type"]>([
  "set_agent_mode_request",
  "set_agent_model_request",
  "set_agent_thinking_request",
  "agent.config.apply.request",
  "agent_permission_response",
  "cancel_agent_request",
  "agent.rewind.request",
  "agent.task.stop.request",
]);

const NEEDS_HOST = text("common.errors.hostRequired");

type HistoryRequest = { cursor?: { seq?: number }; mergeWindow?: boolean } | undefined;

export class ConversationController {
  readonly serverId: string;
  /** The Pane's state, which this controller writes and the Pane's screens read. */
  readonly model: PaneModel;
  transport: ConversationTransport | null = null;
  client!: StoaDaemonClient;

  /** The record epoch and the last numbered event the model has. */
  private epoch: string | null = null;
  private sequence = 0;
  private features: PaneFeatures = noFeatures;
  /** The Host shows this Pane its agent but takes no input from it, as for a share link. */
  private readOnly = false;
  /** The Host's socket for this Pane is up; the Pane's transport says when. */
  private reachable = true;
  private disposed = false;
  /** Whether the model has this controller's client since `connect`. */
  private published = false;
  private readonly events: PaneEvents;
  private readonly actionsInFlight = signal(0);
  private draining = false;
  private prepared = false;
  private cancellations = 0;
  /** The draft `/clear` puts in the Pane's place; the archive request that follows waits for it. */
  private replacing: Promise<void> | null = null;
  /** Each message's thumbnails for the images its agent's record names, kept so rows stay the
   * same objects. */
  private readonly recordedImages = new Map<
    string,
    { refs: NonNullable<UserMessageItem["nativeImages"]>; images: KeptAttachment[] }
  >();

  constructor(
    readonly paneId: string,
    readonly provider: string,
    readonly viewId = paneId,
  ) {
    this.serverId = `stoa:${viewId}`;
    this.model = createPaneModel(this.serverId);
    this.client = this.newClient();
    this.events = new PaneEvents(
      this.model.conversation(paneId),
      (rows) => this.withRecordedImages(rows),
      // A gap in the live rows reads the missing ones from the record.
      async ({ epoch, endSeq }) => {
        await this.history({ direction: "after", cursor: { epoch, seq: endSeq } }).catch((error) =>
          this.report(error),
        );
      },
    );
  }

  /** Whether a user action is still on its way to the Host. */
  busy(): boolean {
    return this.actionsInFlight() > 0;
  }

  connect(transport: ConversationTransport) {
    if (this.disposed) this.client = this.newClient();
    this.disposed = false;
    if (!this.published) {
      this.published = true;
      this.model.setClient(this.client);
    }
    this.model.setFeatures({ providersSnapshot: true, ...this.features });
    this.transport = transport;
    if (this.reachable) this.openClient();
    this.model.setServices(this.services(transport));
  }

  /** The Pane's socket opened or closed. Screens get the client only while it is open. */
  setConnected(connected: boolean) {
    this.reachable = connected;
    if (this.published) this.model.setClient(connected ? this.client : null);
  }

  /** A file or draft Pane's channel came or went. It keeps its client, so unsaved text and file
   * watches carry over to the next channel. */
  setWorkspaceConnected(connected: boolean) {
    const changed = this.reachable !== connected;
    this.reachable = connected;
    if (connected) this.openClient();
    else if (changed) this.client.disconnect();
  }

  setWorkspaceFeatures(features: Partial<PaneFeatures>) {
    this.features = { ...this.features, ...features };
    const shown = this.model.features.peek();
    if (shown) this.model.setFeatures({ ...shown, ...this.features });
  }

  /** The Stoa Host name the conversation shows while it connects. */
  setHostLabel(label: string | undefined) {
    this.model.hostLabel.set(label);
  }

  setCwd(cwd: string) {
    this.changeAgent((agent) => (agent.cwd === cwd ? agent : { ...agent, cwd }));
  }

  /** The Pane's Host is this computer, so the Pane may offer to reveal its files here. */
  setLocalHost(local: boolean) {
    setLocalServer(this.serverId, local && !this.disposed);
  }

  /** A message from a file or draft Pane's channel, which answers its client's requests. */
  deliverWorkspaceMessage(message: unknown) {
    this.client.deliver(message);
  }

  /**
   * The Host's whole state of the Pane, as it answers an attach or a settings change. One older
   * than what the model has in the same record epoch changes nothing.
   */
  snapshot(input: unknown) {
    if (this.disposed) return;
    const snapshot = input as HostSnapshot;
    if (!Array.isArray(snapshot?.timeline?.rows))
      throw new Error(text("common.errors.invalidHostState"));
    const { timeline } = snapshot;
    const sameEpoch = this.epoch === timeline.epoch;
    if (sameEpoch && snapshot.sequence < this.sequence) return;
    this.events.flush();
    this.epoch = timeline.epoch;
    this.sequence = snapshot.sequence;
    this.setWorkspaceFeatures(
      snapshot.workspaceFeatures
        ? { ...noFeatures, ...snapshot.workspaceFeatures }
        : noFileFeatures,
    );
    this.readOnly = snapshot.readOnly === true;
    this.model.setBackgroundTasks(snapshot.backgroundTasks ?? []);
    const before = this.model.agent(this.paneId);
    const agent = this.writeAgent(snapshot.agent);
    this.listSubagents(snapshot.subagents);
    this.writePage({ ...timeline, reset: timeline.reset || !sameEpoch });
    for (const event of snapshot.events ?? []) this.event(event);
    this.events.flush();
    if (before?.turn.current && !agent.turn.current) this.sendNextQueued();
  }

  /** One numbered change to the Pane. One the model already has is passed over. */
  event(input: unknown) {
    if (this.disposed) return;
    const change = input as HostEvent;
    if (!change?.event || typeof change.sequence !== "number") return;
    if (this.epoch === change.epoch && change.sequence <= this.sequence) return;
    this.sequence = change.sequence;
    if (change.protocol) this.client.deliver(change.protocol);
    const replaced = change.event.type === "timeline_replacement" ? change.event : null;
    const newEpoch = this.epoch !== change.epoch;
    if (replaced) this.events.flush();
    this.epoch = change.epoch;
    if (change.workspaceFeatures) {
      this.setWorkspaceFeatures({ ...noFeatures, ...change.workspaceFeatures });
    }
    if (change.backgroundTasks) this.model.setBackgroundTasks(change.backgroundTasks);
    else if (newEpoch) this.model.setBackgroundTasks([]);
    this.writeAgent(change.agent);
    if (replaced) {
      if (replaced.subagents) this.listSubagents(replaced.subagents);
      this.writePage({ ...replaced.timeline, reset: replaced.timeline.reset || newEpoch });
      return;
    }
    if (change.subagent) this.changeSubagent(change.subagent);
    if (!change.stream) return;
    const row = change.row as
      | {
          seq?: number;
          timestamp?: string;
          item?: Extract<NonNullable<HostEvent["stream"]>, { type: "timeline" }>["item"];
        }
      | undefined;
    const event = {
      event: change.stream,
      seq: change.stream.type === "timeline" ? row?.seq : undefined,
      epoch: change.epoch,
      timestamp: new Date(row?.timestamp ?? Date.now()),
    };
    const activity = turnActivity(event);
    if (activity) this.moveTurn(activity);
    if (activity?.kind === "ended" && row?.item) {
      this.events.enqueue({
        ...event,
        seq: row.seq,
        event: {
          type: "timeline",
          provider: change.agent.provider,
          turnId: activity.turnId ?? undefined,
          item: row.item,
        },
      });
    }
    this.events.enqueue(event);
    const turn = this.model.agent(this.paneId)?.turn;
    if (activity && turn && !turn.current) this.sendNextQueued();
  }

  /**
   * Reads a page of the agent's record into the conversation. A page of an epoch the Pane has
   * since left is returned unread; reading forward goes on while the Host has newer rows.
   */
  async history(options: unknown): Promise<unknown> {
    this.events.flush();
    const askedIn = this.epoch;
    const page = (await this.needTransport().call("history", [
      options,
    ])) as AgentTimelineFetchResult;
    if (this.disposed || (this.epoch !== askedIn && page.epoch !== this.epoch)) return page;
    const asked = options as HistoryRequest;
    this.writePage(page, asked?.mergeWindow === true);
    const from = asked?.cursor?.seq ?? -1;
    if (page.direction === "after" && page.hasNewer && page.endSeq !== null && page.endSeq > from)
      await this.history({ direction: "after", cursor: { epoch: page.epoch, seq: page.endSeq } });
    return page;
  }

  /**
   * The user is about to write a prompt: the Host starts an agent process that is not running,
   * such as a Codex app-server an idle release ended, so the turn does not wait for it. Asked once
   * per Pane; the Host decides whether anything starts.
   */
  prepareAgent() {
    if (this.prepared || this.disposed || !this.reachable || !this.transport) return;
    this.prepared = true;
    void this.transport.call("prepare", []).catch(() => {});
  }

  /** Saves a choice into the agent's own settings for its directory, as its CLI saves it.
   * `provider` names a draft's agent; a running Pane's is its own. */
  async saveNativeSettings(input: {
    provider: string | null;
    choices: NativeSettingsChoices;
  }): Promise<NativeSettingsOutcome> {
    if (!this.reachable) throw new Error(NEEDS_HOST);
    return (await this.needTransport().call("saveNativeSettings", [
      input,
    ])) as NativeSettingsOutcome;
  }

  /** `/clear` gives the Pane's place to a fresh draft, then archives the agent; the archive
   * waits for the draft to stand in the Pane's place. */
  replaceWithDraft(target: DraftScreenTarget) {
    const replacing =
      this.transport?.replaceWithDraft?.(target) ??
      Promise.reject(new Error(text("common.errors.cannotReplaceWithDraft")));
    // The archive request reports how it went.
    replacing.catch(() => {});
    this.replacing = replacing;
  }

  /** Stores a file on the Host for a prompt, answering as the client's upload does. */
  async uploadFile(input: HostUpload & { signal?: AbortSignal }) {
    const upload = this.needTransport().uploadFile;
    if (!upload) throw new Error("File upload is unavailable on this Host");
    const bytes = input.bytes instanceof Uint8Array ? input.bytes : new Uint8Array(input.bytes);
    // The Composer uploads as soon as the file picker returns, maybe before an Android Pane has
    // reconnected; the transport waits for its channel rather than failing here.
    const stored = await this.track(() => upload({ ...input, bytes }));
    return {
      requestId: crypto.randomUUID(),
      error: null,
      file: {
        type: "uploaded_file" as const,
        id: stored.id,
        fileName: stored.name,
        mimeType: stored.mime,
        size: stored.size,
        path: stored.id,
      },
    };
  }

  /** Forks the agent's own native session through the chosen turn, or as it stands without a
   * boundary. False when its Host cannot fork it; a fork that fails is reported here. */
  async forkSession({ target, boundary }: ForkSessionRequest) {
    const fork = this.transport?.forkAgent;
    const forkable =
      fork &&
      this.reachable &&
      !this.readOnly &&
      this.features.nativeSessionFork &&
      this.model.agent(this.paneId) !== undefined;
    if (!forkable) return false;
    const placement = target === "workspace" ? "workspace" : "beside";
    await this.userAction(() => fork({ boundary: boundary ?? {}, placement })).catch(() => {});
    return true;
  }

  /** The Host checks the path and gives a token for it; Stoa streams the file with it. */
  async downloadFile(cwd: string, path: string, report: PaneReport) {
    const transport = this.needTransport();
    if (transport.downloadPath) return transport.downloadPath({ cwd, path, report });
    const deliver = transport.downloadFile;
    if (!deliver) throw new Error(text("common.errors.downloadUnavailable"));
    const grant = await this.client.requestDownloadToken(cwd, path);
    if (grant.error || !grant.token)
      throw new Error(grant.error ?? text("common.errors.downloadNotPrepared"));
    const fileName = grant.fileName ?? path.split(/[\\/]/).pop() ?? "download";
    await deliver({ token: grant.token, fileName, report });
  }

  /** Lets go of the Pane: its client, its subagents, its rows and everything else it held. */
  dispose() {
    this.disposed = true;
    this.replacing = null;
    this.events.dispose();
    void this.client.close();
    replaceSubagentList(this.serverId, this.paneId, []);
    setLocalServer(this.serverId, false);
    clearProviderSnapshotIcons(this.serverId);
    this.published = false;
    this.model.dispose();
  }

  private newClient(): StoaDaemonClient {
    const client: StoaDaemonClient = new StoaDaemonClient({
      dispatch: (request, current) =>
        this.carry(request, () => current() && !this.disposed && this.client === client),
      submit: (request) =>
        this.userAction(async () => {
          await this.needTransport().call("send", [
            { text: request.text, images: request.images, wireAttachments: request.attachments },
            request.messageId,
            request.activeTurnBehavior ?? "interrupt",
          ]);
        }),
      upload: (input) => this.uploadFile(input),
      features: () => this.features as unknown as Record<string, boolean>,
    });
    return client;
  }

  private openClient() {
    const client = this.client;
    client.connect().catch((error) => {
      if (!this.disposed && this.reachable && this.client === client) this.report(error);
    });
  }

  /** Carries a client request to the Host and hands back its answer while it is still current. */
  private async carry(request: PaneRequest, current: () => boolean) {
    if (request.type === "archive_agent_request") {
      // Stoa does not archive agents: the agent's Pane closes, or gives its place to the draft
      // `/clear` asked for, and either ends the session.
      await this.leavePane();
      if (current())
        this.client.deliver({
          type: "agent_archived",
          payload: {
            agentId: request.agentId,
            requestId: request.requestId,
            archivedAt: new Date().toISOString(),
          },
        });
      return;
    }
    const ask = async () => {
      if (!this.reachable) throw new Error(NEEDS_HOST);
      const method = request.type === "create_agent_request" ? "createDraft" : "protocol";
      const reply = (await this.needTransport().call(method, [request])) as HostProtocolReply;
      if (!current()) return;
      if (reply.snapshot) this.snapshot(reply.snapshot);
      for (const message of reply.messages) this.client.deliver(message);
    };
    if (userActions.has(request.type)) await this.userAction(ask);
    else await ask();
  }

  private async leavePane() {
    const replacing = this.replacing;
    this.replacing = null;
    if (replacing) return await replacing;
    const close = this.transport?.closePane;
    if (!close) throw new Error(text("common.errors.cannotClosePane"));
    await close();
  }

  private services(transport: ConversationTransport): AgentServices {
    const unavailable = (reason: string) => Promise.reject(new Error(reason));
    return {
      client: this.client,
      history: (options) => this.history(options),
      openScreen: (target) =>
        this.needTransport().openScreen?.(target) ?? unavailable("Pane navigation unavailable"),
      openChanges: transport.openChanges,
      openSubagent: (id) => this.needTransport().openSubagent(id),
      openAgent: (agentId) =>
        this.needTransport().openAgent?.(agentId) ??
        unavailable(text("common.errors.agentPaneUnavailable")),
      canOpenAgent: (agentId) => this.transport?.canOpenAgent?.(agentId) ?? false,
      forkSession: (request) => this.forkSession(request),
      openFile: (path, options) => this.needTransport().openFile(path, options),
      notify: (cause) => this.needTransport().notify(cause),
      attachmentUrl: (image) =>
        this.transport?.attachmentUrl?.(image) ??
        unavailable(text("common.errors.sentImagesUnavailable")),
      downloadFile: (cwd, path, report) => this.downloadFile(cwd, path, report),
      beginCancellation: () => {
        const requestId = ++this.cancellations;
        this.moveTurn({ kind: "stop-asked", request: requestId });
        return requestId;
      },
      settleCancellation: (requestId) =>
        this.moveTurn({ kind: "stop-answered", request: requestId }),
    };
  }

  /** Runs a user action that needs the Host now. */
  private userAction<T>(run: () => Promise<T>): Promise<T> {
    if (!this.reachable) return Promise.reject(new Error(NEEDS_HOST));
    return this.track(run);
  }

  /** Keeps the Pane busy while `run` is on its way and reports its failure in the Pane. */
  private async track<T>(run: () => Promise<T>): Promise<T> {
    this.actionsInFlight.update((count) => count + 1);
    try {
      return await run();
    } catch (error) {
      this.report(error);
      throw error;
    } finally {
      this.actionsInFlight.update((count) => count - 1);
    }
  }

  private needTransport(): ConversationTransport {
    if (!this.transport) throw new Error(NEEDS_HOST);
    return this.transport;
  }

  private report(error: unknown) {
    this.transport?.notify(error);
  }

  private changeAgent(change: (agent: Agent) => Agent) {
    this.model.putAgent(this.paneId, (agent) => agent && change(agent));
  }

  private moveTurn(change: TurnChange) {
    this.changeAgent((agent) => ({ ...agent, turn: followTurn(agent.turn, change) }));
  }

  /** Writes the agent as the Host reports it, under the Pane's ID, with its open questions. */
  private writeAgent(report: AgentReport): Agent {
    if (!report) throw new Error(text("common.errors.hostProtocolUpdate"));
    // A Codex agent's Host ID changes with its sessions; the Pane's ID stays.
    const agent = agentFromReport({ ...report, id: this.paneId }, this.serverId);
    // The report tells which turn runs; a stop the user pressed stays until the Host answers it.
    const existing = this.model.agent(this.paneId);
    if (existing) {
      agent.turn = followTurn(existing.turn, { kind: "reported", current: agent.turn.current });
      if (sameAgentState(existing, agent)) return existing;
    }
    this.model.setAgents(new Map([[this.paneId, agent]]));
    if (existing?.pendingPermissions.length || agent.pendingPermissions.length) {
      const permissions = agent.pendingPermissions.map((request) => {
        const key = promptKey(this.paneId, request);
        return [key, { key, agentId: this.paneId, request }] as const;
      });
      this.model.setPermissions(new Map(permissions));
    }
    return agent;
  }

  private listSubagents(subagents: HostSnapshot["subagents"]) {
    const parentAgentId = this.paneId;
    replaceSubagentList(
      this.serverId,
      parentAgentId,
      subagents.map((subagent) => ({ ...subagent, parentAgentId })),
    );
  }

  private changeSubagent(update: NonNullable<HostEvent["subagent"]>) {
    const parentAgentId = this.paneId;
    switch (update.type) {
      case "upsert":
        return applySubagentUpdate(this.serverId, {
          kind: "upsert",
          subagent: { ...update.subagent, parentAgentId },
        });
      case "remove": {
        const { subagentId } = update;
        return applySubagentUpdate(this.serverId, { kind: "remove", parentAgentId, subagentId });
      }
      case "timeline": {
        const { subagentId, provider, epoch, row } = update;
        const { item, timestamp, seq } = row;
        const at = { parentAgentId, subagentId, provider, epoch, item, timestamp, seq };
        return applySubagentUpdate(this.serverId, { kind: "timeline", ...at });
      }
    }
  }

  /** Merges a page of the record into the rows the conversation holds. */
  private writePage(page: AgentTimelineFetchResult, mergeWindow = false) {
    const conversation = this.model.conversation(this.paneId);
    const held = {
      tail: conversation.tail.peek(),
      head: conversation.head.peek(),
      cursor: conversation.range.peek() ?? undefined,
      newer: conversation.hasNewer.peek(),
    };
    const merged = mergePaneHistory(page, this.provider, held, mergeWindow);
    if (!merged) return;
    conversation.applyPage({
      items: this.withRecordedImages(merged.tail),
      head: this.withRecordedImages(merged.head),
      range: merged.cursor ?? null,
      older: merged.older,
      newer: merged.newer,
      synchronized: true,
      acknowledgedClientMessageIds: merged.acknowledgedClientMessageIds,
    });
  }

  /** Sends the Composer's next queued prompt, joining the turn the agent may have started. */
  private sendNextQueued() {
    const next = this.model.queue.read(this.paneId)[0];
    if (!next || this.draining || !this.reachable || this.readOnly || this.disposed) return;
    this.draining = true;
    const agentId = this.paneId;
    sendQueuedNow({
      agentId,
      id: next.id,
      queue: this.model.queue,
      send: ({ text, attachments }) =>
        sendPrompt({
          client: this.client,
          agentId,
          text,
          attachments,
          encodeImages: encodeImagesForAgent,
          submission: this.model.submissions,
          activeTurnBehavior: "steer",
        }),
    })
      .then((sent) => {
        if (sent.status === "failed") this.report(sent.cause);
      })
      .catch((error) => this.report(error))
      .finally(() => {
        this.draining = false;
      });
  }

  /** A user message without images of its own shows the ones its agent's record names. */
  private withRecordedImages(rows: StreamItem[]): StreamItem[] {
    let changed: StreamItem[] | undefined;
    rows.forEach((row, index) => {
      if (row.kind !== "user_message" || row.images?.length) return;
      const images = this.recordedImagesOf(row);
      if (!images) return;
      changed ??= [...rows];
      changed[index] = { ...row, images };
    });
    return changed ?? rows;
  }

  /** One thumbnail per image the message's record names. An image its agent did not read has a
   * key of its own, which reads no bytes. */
  private recordedImagesOf(row: UserMessageItem): KeptAttachment[] | null {
    const refs = row.nativeImages;
    const messageId = row.messageId ?? row.clientMessageId;
    if (!refs?.length || !messageId) return null;
    const known = this.recordedImages.get(messageId);
    if (known?.refs === refs) return known.images;
    let read = 0;
    const images = refs.map(
      (ref, position): KeptAttachment => ({
        id: `stoa-native-${messageId}-${position}`,
        mimeType: ref.mimeType,
        storageType: "web-indexeddb",
        storageKey: ref.omitted
          ? omittedImageKey(this.serverId, messageId, position)
          : nativeImageKey(this.serverId, messageId, read++),
        fileName: `image-${position + 1}`,
        createdAt: 0,
      }),
    );
    this.recordedImages.set(messageId, { refs, images });
    return images;
  }
}

const sameDate = (a: Date | null | undefined, b: Date | null | undefined) =>
  a === b || (a != null && b != null && a.getTime() === b.getTime());

/**
 * Whether two Agent snapshots carry identical UI/protocol state (ignoring `updatedAt` and
 * `lastActivityAt`, which advance on every streamed text delta without affecting Pane state).
 */
function sameAgentState(a: Agent, b: Agent): boolean {
  return (
    a.id === b.id &&
    a.serverId === b.serverId &&
    a.provider === b.provider &&
    a.cwd === b.cwd &&
    a.workspaceId === b.workspaceId &&
    a.status === b.status &&
    a.usageScopeKey === b.usageScopeKey &&
    a.currentModeId === b.currentModeId &&
    a.lastError === b.lastError &&
    a.title === b.title &&
    a.model === b.model &&
    a.thinkingOptionId === b.thinkingOptionId &&
    a.requiresAttention === b.requiresAttention &&
    a.attentionReason === b.attentionReason &&
    a.background === b.background &&
    a.parentAgentId === b.parentAgentId &&
    a.turn.stopRequest === b.turn.stopRequest &&
    a.turn.current?.turnId === b.turn.current?.turnId &&
    sameDate(a.turn.current?.startedAt, b.turn.current?.startedAt) &&
    sameDate(a.createdAt, b.createdAt) &&
    sameDate(a.lastUserMessageAt, b.lastUserMessageAt) &&
    sameDate(a.attentionTimestamp, b.attentionTimestamp) &&
    sameDate(a.archivedAt, b.archivedAt) &&
    equal(a.capabilities, b.capabilities) &&
    equal(a.backgroundWork, b.backgroundWork) &&
    equal(a.options, b.options) &&
    equal(a.controls, b.controls) &&
    equal(a.lastUsage, b.lastUsage) &&
    equal(a.runtimeInfo, b.runtimeInfo) &&
    equal(a.labels, b.labels) &&
    equal(a.metadata, b.metadata) &&
    equal(a.usageWarning, b.usageWarning) &&
    equal(a.warnings, b.warnings) &&
    equal(a.availableModes, b.availableModes) &&
    equal(a.pendingPermissions, b.pendingPermissions) &&
    equal(a.persistence, b.persistence) &&
    equal(a.turnRetry, b.turnRetry) &&
    equal(a.turnStatus, b.turnStatus) &&
    equal(a.projectPlacement, b.projectPlacement)
  );
}
