import type { AgentPermissionRequest } from "@stoa/agent-protocol/agent-types";
import { type Child, computed, onCleanup, signal, untrack } from "@stoa/view";
import { ConversationSettingsPage, type WorkScreenTarget } from "@/agent";
import { revealHorizontalFocus } from "@/ui/horizontal-focus";
import { startWindowInputTracking } from "../access-activity";
import type { AgentSocket } from "../agent-relay";
import { providerFixture } from "../agent-test-fixtures";
import { base64url } from "../e2e/bytes";
import { importRootKey } from "../e2e/crypto";
import { sealRecord } from "../e2e/stream";
import type { AgentClientMessage } from "../generated/v3-agent-client-message.schema";
import { type MutationActivity, MutationActivityContext } from "../ui/app-context";
import { Button } from "../ui/button";
import { Hint } from "../ui/hint";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { SurfaceActivity } from "../ui/surface";
import { PaneRenderError } from "../workspace-shell/pane-state";
import { fixtureTimestamp } from "./agent-fixture-clock";
import { FixtureFileStore, fixtureWavBytes } from "./agent-fixture-files";
import {
  COMMAND_APPROVAL,
  FAILING_QUESTION_ID,
  FIXTURE_CONTROLS,
  FIXTURE_FILES,
  FIXTURE_IMAGE_ID,
  FIXTURE_IMAGE_MESSAGE,
  FIXTURE_STATES,
  type FixtureAgent,
  type FixtureConversation,
  type FixtureRow,
  type FixtureSubagent,
  GENERATED_IMAGE_PATH,
  generatedImage,
  LIVE_IMAGE_CALL,
  QUESTIONS,
  requestedFixtureState,
  TRACKS_PROGRESS,
} from "./agent-fixture-states";
import { AgentSurface, type AgentSurfaceGuest } from "./agent-surface";
import { AgentWorkSurface } from "./agent-work-surface";
import { RenderErrorBoundary } from "./render-error-boundary";

const pane = "01900000-0000-7000-8000-000000000001";
/** The Root Agent Pane a subagent Pane's subagent belongs to. */
const PARENT_PANE = "fixture-parent-pane";
/** The other agent that sends the `messages` state's message, whose Pane this window shows unless
 * `&sender=unknown`. */
const SENDER_PANE = "fixture-reviewer";
const epoch = "fixture-agent";
const fixtureImageKey = new Uint8Array(32).fill(31);
const fixtureImageDownload = "/__stoa_fixture__/sealed-image";
const FIXTURE_AUDIO_ID = "01900000-0000-7000-8000-00000000004d";
function fixtureImageBytes() {
  const data = fixtureImageUrl().split(",")[1] ?? "";
  return Uint8Array.from(atob(data), (byte) => byte.charCodeAt(0));
}

function installFixturePreviewDownload() {
  const image = fixtureImageBytes();
  const audio = fixtureWavBytes();
  const fetchOriginal = window.fetch;
  window.fetch = async (input, init) => {
    const url = String(input);
    const isImage = url === fixtureImageDownload || url.endsWith(`/downloads/${FIXTURE_IMAGE_ID}`);
    const isAudio = url.endsWith(`/downloads/${FIXTURE_AUDIO_ID}`);
    if (!isImage && !isAudio) return fetchOriginal(input, init);
    const bytes = isAudio ? audio : image;
    const sessionId = isAudio ? FIXTURE_AUDIO_ID : FIXTURE_IMAGE_ID;
    const expected = `bytes=0-${bytes.length + 31}`;
    if (new Headers(init?.headers).get("Range") !== expected)
      return new Response(null, { status: 416 });
    const root = await importRootKey(fixtureImageKey);
    const record = await sealRecord(
      root,
      {
        sessionId,
        index: 0n,
        plainSize: BigInt(bytes.length),
      },
      bytes,
    );
    return new Response(record, {
      status: 206,
      headers: {
        "Content-Range": `bytes 0-${record.length - 1}/${record.length}`,
      },
    });
  };
  onCleanup(() => {
    window.fetch = fetchOriginal;
  });
}

const fixturePreviewApi = {
  async openHostPreview(_daemon: string, url: string, embedded?: boolean, nativePane?: boolean) {
    const response = await fetch("/__stoa_fixture__/preview-session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, embedded, nativePane }),
    });
    if (!response.ok) throw new Error("Fixture Web preview failed");
    return response.json();
  },
  async closeHostPreview() {},
  async previewAddress(_daemonId: string, paneId: string) {
    const response = await fetch(`/__stoa_fixture__/preview-address/${paneId}`);
    if (!response.ok) throw new Error("Fixture address read failed");
    return response.json();
  },
  async savePreviewAddress(_daemonId: string, paneId: string, address: string) {
    const response = await fetch(`/__stoa_fixture__/preview-address/${paneId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ address }),
    });
    if (!response.ok) throw new Error("Fixture address save failed");
  },
};

function fixtureImageSession() {
  return {
    sessionId: FIXTURE_IMAGE_ID,
    previewKey: base64url(fixtureImageKey),
    size: fixtureImageBytes().length,
    mimeType: "image/png",
  };
}

function fixtureAudioSession() {
  return {
    sessionId: FIXTURE_AUDIO_ID,
    previewKey: base64url(fixtureImageKey),
    size: fixtureWavBytes().length,
    mimeType: "audio/wav",
  };
}

/** What the fixture Host received and where the Pane asked Stoa to go, for browser tests:
 * `window.stoaAgentFixture`. */
export interface FixtureLog {
  requests: unknown[];
  navigations: unknown[];
}
function fixtureLog(): FixtureLog {
  const host = window as unknown as { stoaAgentFixture?: FixtureLog };
  host.stoaAgentFixture ??= { requests: [], navigations: [] };
  return host.stoaAgentFixture;
}

function page(
  rows: FixtureRow[],
  options: { direction?: string; cursor?: { seq: number }; limit?: number } = {},
) {
  const limit = options.limit ?? 30;
  const end =
    options.direction === "before"
      ? Math.min(rows.length, (options.cursor?.seq ?? rows.length + 1) - 1)
      : options.direction === "after"
        ? Math.min(rows.length, (options.cursor?.seq ?? 0) + limit)
        : rows.length;
  const start =
    options.direction === "after" ? (options.cursor?.seq ?? 0) : Math.max(0, end - limit);
  const selected = rows.filter((row) => row.seq > start && row.seq <= end);
  return {
    epoch,
    direction: options.direction ?? "tail",
    reset: false,
    staleCursor: false,
    gap: false,
    window: { minSeq: rows.length ? 1 : 0, maxSeq: rows.length, nextSeq: rows.length + 1 },
    hasOlder: start > 0,
    hasNewer: end < rows.length,
    startSeq: selected[0]?.seq ?? null,
    endSeq: selected.at(-1)?.seq ?? null,
    rows: selected,
  };
}
interface ReceiptRecoveryFixture {
  enabled: boolean;
  operations: Set<string>;
  attempts: number;
}
interface FixtureSocketOptions {
  /** Shows the last request in the page header. */
  publish: (value: string) => void;
  conversation: FixtureConversation;
  recovery?: ReceiptRecoveryFixture;
  /** A work Pane's socket: it answers attach with a ready workspace instead of a snapshot. */
  workspace?: boolean;
  openDelay?: number;
  /** Sends the fixture Host has run, by operation ID, across the Pane's connections. */
  operations?: Set<string>;
  /** The Host opened the projection Pane of this provider subagent. */
  onOpenSubagent?: (subagentId: string) => void;
  /** The Pane the socket serves; the conversation's Pane unless a split file state opens another. */
  paneId?: string;
  /** Answer `attach` with this error instead of a snapshot, e.g. an outdated Agent Host. */
  attachError?: { code: string; message: string };
  /** The agent the Host runs, by its Pane, and where; the fixture page's own unless a page shows
   * several, as the static demo does. */
  agent?: { id: string; cwd: string };
}
export class AgentFixtureSocket extends EventTarget {
  readyState = 0;
  bufferedAmount = 0;
  route = "shared" as const;
  sequence = 0;
  providerSequence = 0;
  private uploads = new Map<
    string,
    Extract<AgentClientMessage, { type: "uploadStart" }>["attachment"]
  >();
  /** When the unread finished attention was raised, as the Host raises it when a run ends. */
  attentionAt: string | null = null;
  thinkingOptionId: string | null;
  /** The agent's provider options, which its option controls change. */
  providerOptions: Record<string, unknown>;
  runtime: { provider: string; sessionId: string; model: string; modeId: string };
  modes: FixtureAgent["modes"];
  private conversation: FixtureConversation;
  /** The work Pane's attachment, which workspace messages the Host pushes address. */
  private workspaceAttachment: string | null = null;
  readonly files: FixtureFileStore;
  private readonly agentId: string;
  private readonly cwd: string;
  constructor(private options: FixtureSocketOptions) {
    super();
    this.agentId = options.agent?.id ?? pane;
    this.cwd = options.agent?.cwd ?? "/fixture";
    this.conversation = options.conversation;
    this.files = new FixtureFileStore(fixtureImageUrl().split(",")[1] ?? "", (message) => {
      if (!this.workspaceAttachment) return;
      this.emit({
        type: "provider",
        streamEpoch: this.workspaceAttachment,
        runtimeSequence: 0,
        envelope: { attachmentId: this.workspaceAttachment, workspaceMessage: message },
      });
    });
    this.providerOptions = { ...this.conversation.options };
    const { agent } = this.conversation;
    this.runtime = {
      provider: agent.provider,
      sessionId: "fixture-native",
      model: agent.model,
      modeId: agent.modeId,
    };
    this.modes = agent.modes;
    this.thinkingOptionId = agent.thinkingOptionId;
    setTimeout(() => {
      if (this.readyState === 0) {
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
      }
    }, options.openDelay ?? 0);
  }
  /** Whether the agent runs and what it asks are the session's, as a Host keeps them across the
   * Pane's connections. */
  get lifecycle(): FixtureConversation["lifecycle"] {
    return this.conversation.lifecycle;
  }
  set lifecycle(value: FixtureConversation["lifecycle"]) {
    this.conversation.lifecycle = value;
  }
  get pendingPermissions(): AgentPermissionRequest[] {
    return this.conversation.pendingPermissions;
  }
  set pendingPermissions(value: AgentPermissionRequest[]) {
    this.conversation.pendingPermissions = value;
  }
  private publish(value: object) {
    fixtureLog().requests.push(value);
    this.options.publish(JSON.stringify(value));
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
  /** Delivers in order like a WebSocket, never inside the `send` that caused the reply: a
   * snapshot sent back synchronously would resume the pending send and loop. */
  emit(value: object) {
    const data = JSON.stringify({ paneId: this.options.paneId ?? this.agentId, ...value });
    setTimeout(() => {
      if (this.readyState === 1) this.dispatchEvent(new MessageEvent("message", { data }));
    }, 0);
  }
  snapshotValue() {
    return {
      type: "snapshot",
      transferId: crypto.randomUUID(),
      chunkIndex: 0,
      chunkCount: 1,
      snapshot: {
        streamEpoch: epoch,
        runtimeSequence: this.sequence,
        state: "idle",
        items: [],
        metadata: { provider: this.runtime.provider, cwd: this.cwd },
        providerState: {
          agent: {
            ...providerFixture([], this.lifecycle).agent,
            id: this.agentId,
            provider: this.runtime.provider,
            createdAt: fixtureTimestamp(-300),
            updatedAt: fixtureTimestamp(0),
            // The Host names the agent's workspace by its Pane, as it does the agent.
            workspaceId: this.agentId,
            cwd: this.cwd,
            model: this.runtime.model,
            thinkingOptionId: this.thinkingOptionId,
            runtimeInfo: this.runtime,
            currentModeId: this.runtime.modeId,
            availableModes: this.modes,
            capabilities: {
              ...providerFixture([], this.lifecycle).agent.capabilities,
              ...(this.conversation.agent.supportsNativeSettings !== undefined
                ? { supportsNativeSettings: this.conversation.agent.supportsNativeSettings }
                : {}),
            },
            controls: this.conversation.controls,
            options: this.providerOptions,
            pendingPermissions: this.pendingPermissions,
            requiresAttention: this.attentionAt !== null,
            attentionReason: this.attentionAt ? "finished" : null,
            attentionTimestamp: this.attentionAt,
            archivedAt: this.conversation.archivedAt ?? null,
            ...(this.conversation.usage ? { lastUsage: this.conversation.usage } : {}),
            ...this.usageWarning(),
            ...(this.conversation.warnings ? { warnings: this.conversation.warnings } : {}),
            ...(this.conversation.title ? { title: this.conversation.title } : {}),
            ...this.activeTurnOverride(),
          },
          provider: this.runtime.provider,
          lifecycle: this.lifecycle,
          sessionId: "fixture-native",
          sequence: this.providerSequence,
          timeline: page(this.conversation.rows),
          capabilities: { supportsStreaming: true, supportsRewindConversation: true },
          features: [],
          workspaceFeatures: {
            // `&fork=none`: no fork; `&fork=tail`: fork only from the end of the conversation.
            nativeSessionFork: new URLSearchParams(window.location.search).get("fork") !== "none",
            ...(new URLSearchParams(window.location.search).get("fork") === "tail"
              ? { nativeSessionForkTailOnly: true }
              : {}),
            fsEntryOps: true,
            fsEntryDuplicate: true,
            workspaceFileEditing: true,
            providerSubagents: true,
            projectedSubagentTimeline: true,
            providerSubagentNesting: true,
            // `&stop`: an agent that stops its subagents and background commands one by one.
            taskStop: new URLSearchParams(window.location.search).has("stop"),
          },
          runtime: this.runtime,
          availableModes: this.modes,
          persistence: null,
          pendingPermissions: this.pendingPermissions,
          activeTurns: this.lifecycle === "running" ? ["fixture-live"] : [],
          subagents: this.conversation.subagents,
          backgroundTasks: this.conversation.backgroundTasks,
        },
      },
    };
  }
  /** Adds timing and provider waits to the fixture's running turn report. */
  private activeTurnOverride() {
    if (this.lifecycle !== "running") return {};
    const { turnRetry: retry, turnStatus: status, activeTurn } = this.conversation;
    if (!retry && !status) return activeTurn ? { activeTurn } : {};
    return {
      activeTurn: {
        turnId: "turn",
        startedAt: fixtureTimestamp(-95),
        status,
        ...(retry && {
          retry: {
            attempt: retry.attempt,
            maxRetries: retry.maxRetries,
            errorStatus: retry.errorStatus,
            error: retry.error,
            retryAt: fixtureTimestamp(retry.inSeconds),
          },
        }),
      },
    };
  }
  /** The usage limit the agent warns about, as a Host reports it (Stoa patch 0030). */
  private usageWarning() {
    const warning = this.conversation.usageWarning;
    if (!warning) return {};
    const { resetsInDays, ...rest } = warning;
    return { usageWarning: { ...rest, resetsAt: fixtureTimestamp(resetsInDays * 86_400) } };
  }
  snapshot() {
    this.emit(this.snapshotValue());
  }
  event(
    event: object,
    lifecycle: FixtureConversation["lifecycle"] = "running",
    outcomeNotice?: FixtureRow["item"],
  ) {
    if (this.lifecycle === "running" && lifecycle !== "running")
      this.attentionAt ??= new Date().toISOString();
    this.lifecycle = lifecycle;
    const permission = event as {
      type: string;
      request?: AgentPermissionRequest;
      requestId?: string;
      item?: FixtureRow["item"];
      turnId?: string;
    };
    if (permission.type === "permission_requested" && permission.request)
      this.pendingPermissions = [...this.pendingPermissions, permission.request];
    if (permission.type === "permission_resolved")
      this.pendingPermissions = this.pendingPermissions.filter(
        (request) => request.id !== permission.requestId,
      );
    let row: { seq: number; timestamp: string; item: FixtureRow["item"] } | undefined;
    const item = outcomeNotice ?? (permission.type === "timeline" ? permission.item : undefined);
    if (item) {
      const seq = (this.conversation.rows.at(-1)?.seq ?? 0) + 1;
      const timestamp = new Date().toISOString();
      this.conversation.rows.push({
        seq,
        seqStart: seq,
        seqEnd: seq,
        sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
        collapsed: [],
        timestamp,
        ...(permission.turnId ? { turnId: permission.turnId } : {}),
        item,
      });
      row = { seq, timestamp, item };
    }
    this.emit({
      type: "provider",
      streamEpoch: epoch,
      runtimeSequence: ++this.sequence,
      envelope: {
        paneId: this.agentId,
        agent: this.snapshotValue().snapshot.providerState.agent,
        ...(permission.type === "state" ? {} : { stream: event }),
        epoch,
        sequence: ++this.providerSequence,
        lifecycle,
        activeTurns: lifecycle === "running" ? ["fixture-live"] : [],
        backgroundTasks: this.conversation.backgroundTasks,
        event,
        ...(row ? { row } : {}),
      },
    });
  }
  /** Publishes the updated list when the first background command exits. */
  finishBackgroundCommand() {
    this.conversation.backgroundTasks = this.conversation.backgroundTasks?.slice(1);
    this.event({ type: "state", lifecycle: this.lifecycle }, this.lifecycle);
  }
  /** The Host's report that the first running provider subagent finished, as it reports a
   * subagent's change while the parent works. */
  finishSubagent() {
    const running = this.conversation.subagents.find((subagent) => subagent.status === "running");
    if (running) this.endSubagent(running, "completed");
  }
  /** The Host's report of the subagent or background command the Pane asked it to stop. */
  private stopTask(id: string) {
    const subagent = this.conversation.subagents.find((known) => known.id === id);
    if (subagent) return this.endSubagent(subagent, "canceled");
    this.conversation.backgroundTasks = this.conversation.backgroundTasks?.filter(
      (task) => task.id !== id,
    );
    this.event({ type: "state", lifecycle: this.lifecycle }, this.lifecycle);
  }
  private endSubagent(running: FixtureSubagent, status: "completed" | "canceled") {
    running.status = status;
    this.emit({
      type: "provider",
      streamEpoch: epoch,
      runtimeSequence: ++this.sequence,
      envelope: {
        paneId: this.agentId,
        agent: this.snapshotValue().snapshot.providerState.agent,
        event: { type: "state", lifecycle: this.lifecycle },
        epoch,
        sequence: ++this.providerSequence,
        lifecycle: this.lifecycle,
        activeTurns: this.lifecycle === "running" ? ["fixture-live"] : [],
        subagent: {
          type: "upsert",
          subagent: {
            ...running,
            parentAgentId: this.agentId,
            description: running.description ?? null,
            subtitle: running.subtitle ?? null,
            toolCallId: null,
          },
        },
      },
    });
  }
  /** The conversation's messages that contain `query`, as the Host's timeline search finds them. */
  private searchLocations(query: string) {
    const needle = query.toLowerCase();
    return this.conversation.rows.flatMap((row) =>
      "text" in row.item &&
      typeof row.item.text === "string" &&
      row.item.text.toLowerCase().includes(needle)
        ? [
            {
              seq: row.seq,
              role: row.item.type === "user_message" ? "user" : "assistant",
              count: row.item.text.toLowerCase().split(needle).length - 1,
            },
          ]
        : [],
    );
  }
  /** The Host's answers to one original protocol request. */
  private protocol(request: {
    type: string;
    requestId: string;
    agentId: string;
    thinkingOptionId?: string;
    modelId?: string;
    modeId?: string;
    config?: {
      thinkingOptionId?: string;
      modelId?: string;
      modeId?: string;
      options?: Record<string, unknown>;
    };
    draftConfig?: {
      provider: string;
      providerOptions?: Record<string, unknown>;
    };
    response?: unknown;
  }) {
    const payload = { requestId: request.requestId, agentId: request.agentId };
    const messages: unknown[] = [];
    if (request.type === "file_explorer_request") {
      const r = request as unknown as { cwd?: string; mode: string; path?: string };
      messages.push(
        this.files.explore({
          requestId: request.requestId,
          cwd: r.cwd,
          mode: r.mode,
          path: r.path ?? ".",
        }),
      );
    }
    if (request.type === "file_download_token_request") {
      const { cwd, path, preview } = request as unknown as {
        cwd: string;
        path: string;
        preview?: boolean;
      };
      const isImage = preview === true && path.endsWith("preview/mark.png");
      const isAudio = preview === true && path.endsWith("preview/tone.wav");
      const session = isImage ? fixtureImageSession() : isAudio ? fixtureAudioSession() : null;
      const available = session !== null;
      messages.push({
        type: "file_download_token_response",
        payload: {
          ...payload,
          cwd,
          path,
          token: session?.sessionId ?? null,
          error: available ? null : "File not found",
          fileName: isImage ? "mark.png" : isAudio ? "tone.wav" : null,
          mimeType: session?.mimeType ?? null,
          size: session?.size ?? null,
        },
      });
    }
    const fileAnswer = this.files.answer(request);
    if (fileAnswer) messages.push(fileAnswer);
    const subagentRequest = request as unknown as { parentAgentId: string; subagentId: string };
    if (request.type === "get_providers_snapshot_request")
      messages.push({
        type: "get_providers_snapshot_response",
        payload: {
          requestId: request.requestId,
          generatedAt: new Date().toISOString(),
          entries: [this.conversation.agent, ...this.conversation.otherProviders].map((agent) => ({
            provider: agent.provider,
            status: "ready",
            enabled: true,
            modes: agent.modes,
            defaultModeId: agent.modeId,
            models: agent.models.map((model) => ({ ...model, provider: agent.provider })),
            ...(agent.imageMimeTypes ? { imageMimeTypes: agent.imageMimeTypes } : {}),
            ...(agent.supportsNativeSettings !== undefined
              ? { supportsNativeSettings: agent.supportsNativeSettings }
              : {}),
          })),
        },
      });
    else if (request.type === "provider.controls.list.request" && request.draftConfig)
      messages.push({
        type: "provider.controls.list.response",
        payload: {
          requestId: request.requestId,
          provider: request.draftConfig.provider,
          controls:
            request.draftConfig.provider === this.conversation.agent.provider
              ? this.conversation.controls
              : [],
          options: request.draftConfig.providerOptions ?? {},
          fetchedAt: new Date().toISOString(),
          error: null,
        },
      });
    else if (request.type === "list_commands_request")
      messages.push({
        type: "list_commands_response",
        payload: {
          ...payload,
          commands: [
            {
              name: "review",
              description: "변경 사항을 검토합니다",
              argumentHint: "",
            },
          ],
          error: null,
        },
      });
    // The original opener looks a linked path up by suffix; the fixture workspace has no match.
    else if (request.type === "directory_suggestions_request") {
      const query = String((request as unknown as { query?: string }).query ?? "").toLowerCase();
      const entries = Object.keys(FIXTURE_FILES)
        .filter((path) => query && path.toLowerCase().includes(query))
        .map((path) => ({ path, kind: "file" }));
      messages.push({
        type: "directory_suggestions_response",
        payload: { requestId: request.requestId, directories: [], entries, error: null },
      });
    } else if (request.type === "agent.provider_subagents.list.request")
      messages.push({
        type: "agent.provider_subagents.list.response",
        payload: {
          requestId: request.requestId,
          parentAgentId: subagentRequest.parentAgentId,
          subagents: this.conversation.subagents.map((subagent) => ({
            ...subagent,
            parentAgentId: subagentRequest.parentAgentId,
            parentSubagentId: subagent.parentSubagentId ?? null,
            description: subagent.description ?? null,
            subtitle: subagent.subtitle ?? null,
            toolCallId: null,
          })),
          error: null,
        },
      });
    else if (request.type === "agent.provider_subagents.timeline.get.request") {
      const subagent = this.conversation.subagents.find(
        (entry) => entry.id === subagentRequest.subagentId,
      );
      const timeline = page(this.conversation.subagentRows[subagentRequest.subagentId] ?? []);
      messages.push({
        type: "agent.provider_subagents.timeline.get.response",
        payload: {
          ...timeline,
          requestId: request.requestId,
          parentAgentId: subagentRequest.parentAgentId,
          subagentId: subagentRequest.subagentId,
          provider: subagent?.provider ?? null,
          projection: "projected",
          startCursor: timeline.startSeq === null ? null : { epoch, seq: timeline.startSeq },
          endCursor: timeline.endSeq === null ? null : { epoch, seq: timeline.endSeq },
          error: subagent ? null : "Unknown subagent",
        },
      });
    } else if (
      request.type === "agent.config.apply.request" ||
      request.type.startsWith("set_agent_")
    ) {
      const config = request.config ?? request;
      if (config.thinkingOptionId !== undefined) this.thinkingOptionId = config.thinkingOptionId;
      if (config.modelId !== undefined) this.runtime.model = config.modelId;
      if (config.modeId !== undefined) this.runtime.modeId = config.modeId;
      if ("options" in config && config.options)
        Object.assign(this.providerOptions, config.options);
      messages.push({
        type:
          request.type === "agent.config.apply.request"
            ? "agent.config.apply.response"
            : request.type.replace("_request", "_response"),
        payload: { ...payload, accepted: true, error: null, notice: null },
      });
    } else if (
      request.type === "agent_permission_response" &&
      request.requestId === FAILING_QUESTION_ID
    )
      messages.push({
        type: "rpc_error",
        payload: { requestId: request.requestId, error: "The fixture Host lost the answer" },
      });
    else if (request.type === "agent_permission_response") {
      const pending = this.pendingPermissions.find((item) => item.id === request.requestId);
      this.event(
        {
          type: "permission_resolved",
          provider: "codex",
          requestId: request.requestId,
          resolution: request.response,
        },
        pending?.name === "request_user_input_async" ? this.lifecycle : "idle",
      );
      messages.push({
        type: "agent_permission_resolved",
        payload: { ...payload, resolution: request.response },
      });
    } else if (request.type === "cancel_agent_request") {
      this.lifecycle = "idle";
      messages.push({
        type: "cancel_agent_response",
        payload: {
          ...payload,
          agent: this.snapshotValue().snapshot.providerState.agent,
          error: null,
        },
      });
    } else if (request.type === "clear_agent_attention") {
      this.attentionAt = null;
      messages.push({
        type: "clear_agent_attention_response",
        payload: { ...payload, agents: [this.snapshotValue().snapshot.providerState.agent] },
      });
    } else if (request.type === "agent.rewind.request")
      messages.push({
        type: "agent.rewind.response",
        payload: { ...payload, ok: true, error: null },
      });
    else if (request.type === "agent.task.stop.request") {
      this.stopTask(String((request as { taskId?: string }).taskId));
      messages.push({
        type: "agent.task.stop.response",
        payload: { ...payload, ok: true, error: null },
      });
    } else if (request.type === "agent.timeline.search.request")
      messages.push({
        type: "agent.timeline.search.response",
        payload: {
          requestId: request.requestId,
          agentId: request.agentId,
          epoch,
          locations: this.searchLocations(String((request as { query?: string }).query ?? "")),
          nextCursor: null,
          error: null,
        },
      });
    else if (
      !request.type.startsWith("fs.file.") &&
      !request.type.startsWith("fs.entry.") &&
      request.type !== "file_explorer_request" &&
      request.type !== "file_download_token_request"
    )
      messages.push({
        type: "rpc_error",
        payload: {
          requestId: request.requestId,
          error: `Unsupported fixture request ${request.type}`,
        },
      });
    this.publish(request);
    if (request.type === "file_download_token_request") return { messages };
    return { messages, snapshot: this.snapshotValue().snapshot.providerState };
  }
  send(text: string) {
    const message = JSON.parse(text) as AgentClientMessage;
    if (message.type === "attach") {
      if (this.options.workspace) this.workspaceAttachment = message.attachmentId;
      setTimeout(() => {
        if (this.options.attachError) {
          this.emit({
            type: "error",
            attachmentId: message.attachmentId,
            code: this.options.attachError.code,
            message: this.options.attachError.message,
          });
          return;
        }
        if (this.options.workspace) {
          this.emit({
            type: "provider",
            streamEpoch: message.attachmentId,
            runtimeSequence: 0,
            envelope: { attachmentId: message.attachmentId, workspaceReady: true },
          });
        } else {
          this.snapshot();
        }
      }, 20);
      return;
    }
    if (message.type === "openSubagent" || message.type === "forkAgent") {
      this.publish(message);
      if (message.type === "openSubagent") this.options.onOpenSubagent?.(message.subagentId);
    }
    if (message.type === "providerAction" && message.action.type === "provider") {
      const { method } = message.action;
      const args = message.action.args as unknown[];
      let value: unknown = null;
      if (method === "protocol")
        value = this.protocol(args[0] as Parameters<typeof this.protocol>[0]);
      else if (method === "catalog")
        value = {
          models: this.conversation.agent.models,
          modes: this.modes,
          defaultModeId: this.conversation.agent.modeId,
        };
      // A draft's first send asks the Host to create its agent with the Composer's choices.
      else if (method === "createDraft") this.publish(args[0] as object);
      else if (method === "commands") value = [];
      // The agent a typed command starts stays starting unless the state says why it did not.
      else if (method === "launchStatus")
        value = { failed: this.conversation.launchFailure ?? null };
      // A pick saved into the agent's own settings: the fixture Host records it and says the
      // agent's project layer overrides a model, so a test sees each kind of outcome.
      else if (method === "saveNativeSettings") {
        this.publish({ method, args });
        const choices = (args[0] as { choices?: Record<string, unknown> }).choices ?? {};
        const options = (choices.options as Record<string, unknown> | undefined) ?? {};
        const savedOptions = Object.keys(options)
          .filter((key) => key === "auto_accept")
          .map((key) => `option:${key}`);
        const sessionOnlyOptions = Object.keys(options)
          .filter((key) => key !== "auto_accept")
          .map((key) => ({ setting: `option:${key}`, reason: "no-mechanism" }));
        value = {
          saved: [
            ...("model" in choices ? ["model"] : []),
            ...("modeId" in choices ? ["mode"] : []),
            ...("thinkingOptionId" in choices ? ["thinking"] : []),
            ...savedOptions,
          ],
          overridden:
            "model" in choices
              ? [{ setting: "model", by: "project", path: "/workspace/.codex/config.toml" }]
              : [],
          sessionOnly: sessionOnlyOptions,
        };
      } else if (method === "attachmentDownload") {
        const { messageId, index } = args[0] as { messageId: string; index: number };
        value =
          messageId === FIXTURE_IMAGE_MESSAGE && index === 0
            ? fixtureImageSession()
            : { sessionId: "missing" };
      } else if (method === "fileDownload" && args[0] === FIXTURE_IMAGE_ID) {
        value = fixtureImageSession();
      } else if (method === "fileDownload" && args[0] === FIXTURE_AUDIO_ID) {
        value = fixtureAudioSession();
      } else if (method === "configure") {
        Object.assign(this.runtime, args[0]);
        this.publish({ method, args });
        value = this.snapshotValue().snapshot.providerState;
      } else if (method === "send") {
        const recovery = this.options.recovery;
        if (recovery?.enabled) {
          recovery.attempts++;
          const replay = recovery.operations.has(message.operationId);
          recovery.operations.add(message.operationId);
          this.publish({
            method,
            attempts: recovery.attempts,
            executions: recovery.operations.size,
            replay,
          });
          if (!replay) {
            // Model accepted the work; lose both response and receipt in transit.
            setTimeout(() => this.close(), 100);
            return;
          }
          this.emit({
            type: "commandReceipt",
            operationId: message.operationId,
            accepted: true,
            code: "accepted",
          });
          return;
        }
        // The Host's durable operation store runs a send once and replays only its receipt.
        if (this.options.operations?.has(message.operationId)) {
          this.emit({
            type: "commandReceipt",
            operationId: message.operationId,
            accepted: true,
            code: "accepted",
          });
          return;
        }
        this.options.operations?.add(message.operationId);
        this.publish({ method, args });
        this.lifecycle = "running";
        value = this.snapshotValue().snapshot.providerState;
        this.snapshot();
      } else if (method === "interrupt") {
        this.publish({ method, args });
        this.lifecycle = "idle";
        this.snapshot();
        value = {};
      } else if (method === "history")
        value = page(this.conversation.rows, args[0] as Parameters<typeof page>[1]);
      else if (method === "rewind") {
        this.publish({ method, args });
        value = this.snapshotValue().snapshot.providerState;
      } else if (method === "respond") {
        this.publish({ method, args });
        this.event(
          {
            type: "permission_resolved",
            provider: "codex",
            requestId: args[0],
            resolution: args[1],
          },
          "idle",
        );
      } else if (method === "search")
        value = {
          agentId: this.agentId,
          epoch,
          locations: this.searchLocations(String(args[0])),
          nextCursor: null,
          error: null,
        };
      const result = {
        type: "providerActionResult",
        attachmentId: message.attachmentId,
        operationId: message.operationId,
        result: { type: "provider", value },
      };
      const listing = args[0] as { type?: string; mode?: string } | undefined;
      // A listing waits, its receipt with it, while the fixture holds listings, as a slow Host's
      // does.
      if (
        method === "protocol" &&
        listing?.type === "file_explorer_request" &&
        listing.mode === "list"
      ) {
        this.files.whenListed(() => {
          this.emit(result);
          this.emit({
            type: "commandReceipt",
            operationId: message.operationId,
            accepted: true,
            code: "accepted",
          });
        });
        return;
      }
      this.emit(result);
    }
    if (message.type === "uploadStart") {
      this.uploads.set(message.attachment.id, message.attachment);
      this.publish({ type: message.type, attachment: message.attachment });
    }
    if (message.type === "uploadComplete") {
      const attachment = this.uploads.get(message.fileId);
      if (!attachment) throw new Error("Fixture upload was not started");
      this.emit({
        type: "attachmentReady",
        attachmentId: message.attachmentId,
        operationId: message.operationId,
        attachment,
      });
      this.uploads.delete(message.fileId);
    }
    this.emit({
      type: "commandReceipt",
      operationId: message.operationId,
      accepted: true,
      code: "accepted",
    });
  }
}
export default function AgentFixture(): Child {
  if (new URLSearchParams(window.location.search).get("agentFixtures") === "pdf")
    return <PdfFixturePage />;
  return <ConversationFixture />;
}

/** The PDF fixture, loaded when it is asked for. */
function PdfFixturePage(): Child {
  const page = signal<(() => Child) | null>(null);
  let gone = false;
  onCleanup(() => {
    gone = true;
  });
  void import("./pdf-fixture").then((module) => {
    if (!gone) page.set(() => module.default);
  });
  return () => {
    const Page = page();
    return Page ? untrack(() => <Page />) : <div role="status">PDF Fixture를 불러오는 중…</div>;
  };
}

/** The image the fixture Host keeps for a sent message: two overlapping buttons. */
function fixtureImageUrl() {
  const canvas = document.createElement("canvas");
  canvas.width = 320;
  canvas.height = 200;
  const context = canvas.getContext("2d");
  if (context) {
    context.fillStyle = "#e8eef7";
    context.fillRect(0, 0, 320, 200);
    context.fillStyle = "#3b6fd8";
    context.fillRect(40, 120, 200, 44);
    context.fillStyle = "#d8533b";
    context.fillRect(200, 110, 80, 64);
  }
  return canvas.toDataURL("image/png");
}

/** The file the `file` state opens: `src/config.ts`, or `&file=<path>` at `&line=<n>`. */
function fixtureFileTarget(): WorkScreenTarget {
  const params = new URLSearchParams(window.location.search);
  const line = Number(params.get("line"));
  return {
    kind: "file",
    path: params.get("file") ?? "src/config.ts",
    ...(line > 0 ? { lineStart: line } : {}),
  };
}

/** Where a work Pane state opens. */
const WORK_TARGETS: Record<"draft" | "launching" | "file" | "files", () => WorkScreenTarget> = {
  draft: () => ({ kind: "draft", draftId: "fixture-draft", newAgent: true, attachments: [] }),
  launching: () => ({
    kind: "draft",
    draftId: "fixture-draft",
    newAgent: true,
    attachments: [],
    launching: true,
  }),
  file: fixtureFileTarget,
  files: () => ({ kind: "files" }),
};

/** The second Pane of the split file state (`&split`). */
const SPLIT_PANE = "01900000-0000-7000-8000-000000000002";

/**
 * Two file Panes of one Tab side by side, as the workspace shell lays out a split Tab: the Pane
 * that last took focus is the focused one, as `pane-leaf` decides it, and only it takes the
 * screen's keys. The second Pane shows `src/keyboard.ts`.
 */
function SplitFilePanes(props: {
  first: WorkScreenTarget;
  connectSocket: (paneId?: string) => AgentSocket;
  onOpen: (target: WorkScreenTarget, cwd: string) => Promise<void>;
}): Child {
  const focused = signal(pane);
  const panes = [
    { id: pane, target: props.first },
    { id: SPLIT_PANE, target: { kind: "file", path: "src/keyboard.ts" } as WorkScreenTarget },
  ];
  return (
    <div class="flex min-h-0 min-w-0 flex-1 gap-2">
      {panes.map((entry, index) => (
        <section
          aria-label={`파일 패널 ${index + 1}`}
          class="flex min-h-0 min-w-0 flex-1"
          onFocusIn={() => focused.set(entry.id)}
        >
          <AgentWorkSurface
            paneId={entry.id}
            provider="codex"
            cwd="/fixture"
            target={entry.target}
            focused={() => focused() === entry.id}
            connectSocket={props.connectSocket}
            onOpen={props.onOpen}
          />
        </section>
      ))}
    </div>
  );
}

function ConversationFixture(): Child {
  const [stateName, state] = requestedFixtureState(window.location.search);
  const conversation = state.conversation();
  const { surface } = state;
  const params = () => new URLSearchParams(window.location.search);
  const screen = signal<WorkScreenTarget | null>(
    surface === "draft" || surface === "launching" || surface === "file" || surface === "files"
      ? WORK_TARGETS[surface]()
      : null,
  );
  const workCwd = signal("/fixture");
  /** The provider subagent whose projection Pane the fixture shows. */
  const subagent = signal<string | null>(
    surface === "subagent" ? (conversation.subagents[0]?.id ?? null) : null,
  );
  const remounts = signal(0);
  const active = signal(true);
  const reply = signal("");
  const failing = signal(surface === "pane-error");
  const splitFiles = surface === "file" && params().has("split");
  /** `&unfocused` starts the Agent Pane as an unfocused Pane of a split Tab, which takes focus
   * when focus enters it, as the workspace shell focuses a Pane. */
  const paneFocused = signal(!params().has("unfocused"));
  let socket: AgentFixtureSocket | undefined;
  const recovery: ReceiptRecoveryFixture = {
    enabled: params().has("sendReceiptRecovery"),
    operations: new Set(),
    attempts: 0,
  };
  const operations = new Set<string>();
  /** The next Agent socket opens this much later, as a slow reconnection does. */
  const reconnect = { delay: 0 };
  const connect = () => {
    const next = new AgentFixtureSocket({
      publish: (value) => reply.set(value),
      conversation,
      recovery,
      operations,
      openDelay: reconnect.delay,
      attachError:
        surface === "host-update-required"
          ? {
              code: "agent_host_update_required",
              message:
                "에이전트 Host 업데이트가 필요합니다. 작업을 마친 뒤 에이전트 Host를 교체하면 저장된 대화에서 다시 시작할 수 있습니다.",
            }
          : undefined,
      onOpenSubagent: (id) => {
        subagent.set(id);
        remounts.update((value) => value + 1);
      },
    });
    reconnect.delay = 0;
    socket = next;
    return next as unknown as AgentSocket;
  };
  /** The work Pane's Host refuses file writes, as a read-only or full disk does. */
  const refuseWrites = signal(false);
  /** The work Pane's Host holds directory listings until released, as a slow Host does. */
  const holdListings = signal(params().get("listing") === "held");
  /** The work Pane's latest connection, whose Host the disk buttons change files on. */
  const work: { socket: AgentFixtureSocket | null } = { socket: null };
  const connectWork = (paneId?: string) => {
    work.socket = new AgentFixtureSocket({
      publish: (value) => reply.set(value),
      conversation,
      workspace: true,
      paneId,
    });
    return work.socket as unknown as AgentSocket;
  };
  /** `&navigation=failing`: Stoa cannot open the Panes the Agent Pane asks for. */
  const navigationFails = params().get("navigation") === "failing";
  const open = async (target: WorkScreenTarget, cwd: string) => {
    if (navigationFails) throw new Error("이 화면을 열 수 없습니다");
    fixtureLog().navigations.push({ target, cwd });
    workCwd.set(cwd);
    screen.set(target);
  };
  /** A share link's guest: the fixture serves the Host's sent images itself. */
  installFixturePreviewDownload();
  const guest: AgentSurfaceGuest | undefined =
    surface !== "readonly" && stateName !== "image"
      ? undefined
      : (() => {
          return {
            downloadUrl: (session: string) =>
              session === FIXTURE_IMAGE_ID ? fixtureImageDownload : "about:blank",
            openSubagent: async (subagentId: string) => {
              fixtureLog().navigations.push({ subagentId });
            },
            forkAgent: async (fork: () => Promise<void>) => fork(),
            opened: () => {},
          };
        })();
  /** The Agent Panes this window shows besides the fixture's own; focusing one is recorded, and
   * the parent's brings the fixture back to the conversation. */
  const shown = new Set([PARENT_PANE]);
  if (params().get("sender") !== "unknown") shown.add(SENDER_PANE);
  const activity: MutationActivity = {
    busy: () => false,
    pending: () => false,
    reload: async () => undefined,
    ensurePane: async () => {},
    hasAgentPane: (paneId: string) => shown.has(paneId),
  };
  const focusPane = (event: Event) => {
    const { paneId } = (event as CustomEvent<{ paneId: string }>).detail;
    fixtureLog().navigations.push({ focusPane: paneId });
    if (paneId === PARENT_PANE) {
      subagent.set(null);
      screen.set(null);
    }
  };
  window.addEventListener("stoa-focus-pane", focusPane);
  onCleanup(() => window.removeEventListener("stoa-focus-pane", focusPane));
  onCleanup(startWindowInputTracking());
  const changeState = (next: string | null) => {
    if (!next || next === stateName) return;
    const search = params();
    search.set("agentFixtures", "stoa");
    search.set("state", next);
    window.location.search = search.toString();
  };
  const states = Object.entries(FIXTURE_STATES).map(([value, { label }]) => ({ value, label }));
  const content = computed(() => {
    if (failing()) return "failing";
    if (surface === "settings") return "settings";
    const target = screen();
    if (target && splitFiles) return `split:${remounts()}`;
    if (target) return `work:${workCwd()}:${remounts()}`;
    return `agent:${subagent() ?? "agent"}:${remounts()}`;
  });
  return (
    <main class="flex h-dvh flex-col bg-surface">
      <header
        onFocusIn={revealHorizontalFocus}
        class="flex shrink-0 gap-2 overflow-x-auto p-2 scroll-p-2 [&>*]:shrink-0"
      >
        <Select value={stateName} items={states} onValueChange={changeState}>
          <SelectTrigger aria-label="Fixture 상태" class="w-40">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {states.map(({ value, label }) => (
              <SelectItem value={value}>{label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          onClick={() =>
            socket?.event({ type: "permission_requested", provider: "codex", request: QUESTIONS })
          }
        >
          질문 2개
        </Button>
        <Button
          onClick={() =>
            socket?.event({
              type: "permission_requested",
              provider: "codex",
              request: COMMAND_APPROVAL,
            })
          }
        >
          승인 요청
        </Button>
        <Button onClick={() => remounts.update((value) => value + 1)}>패널 다시 마운트</Button>
        <Button onClick={() => active.update((value) => !value)}>패널 숨김 전환</Button>
        <Button
          onClick={() => {
            reconnect.delay = 3_000;
            socket?.close();
          }}
        >
          연결 끊김
        </Button>
        <Button
          onClick={() =>
            socket?.event(
              {
                type: "timeline",
                provider: "codex",
                item: {
                  type: "tool_call",
                  callId: "fixture-tool",
                  name: "Bash",
                  status: "completed",
                  error: null,
                  detail: {
                    type: "shell",
                    command: "printf fixture",
                    output: "fixture output",
                    exitCode: 0,
                  },
                },
              },
              "idle",
            )
          }
        >
          도구 결과
        </Button>
        <Button
          onClick={() =>
            socket?.event(
              {
                type: "timeline",
                provider: "codex",
                item: {
                  type: "assistant_message",
                  messageId: "fixture-followup",
                  text: "백그라운드 작업이 끝나고 이어진 최종 답변입니다.",
                },
              },
              "idle",
            )
          }
        >
          실시간 답변
        </Button>
        <Button
          onClick={() =>
            socket?.event({ type: "turn_started", provider: "codex", turnId: "fixture-live" })
          }
        >
          작업 계속
        </Button>
        <Button
          onClick={() =>
            socket?.event(
              { type: "turn_completed", provider: "codex", turnId: "fixture-live" },
              "idle",
            )
          }
        >
          작업 완료
        </Button>
        {stateName === "generated-image" && (
          <>
            <Button
              onClick={() =>
                socket?.event({
                  type: "timeline",
                  provider: "codex",
                  turnId: "fixture-live",
                  item: generatedImage(LIVE_IMAGE_CALL, null),
                })
              }
            >
              이미지 생성 시작
            </Button>
            <Button
              onClick={() =>
                socket?.event({
                  type: "timeline",
                  provider: "codex",
                  turnId: "fixture-live",
                  item: generatedImage(LIVE_IMAGE_CALL, GENERATED_IMAGE_PATH),
                })
              }
            >
              이미지 생성 완료
            </Button>
          </>
        )}
        {stateName === "acp-feedback" && (
          <Button
            onClick={() =>
              socket?.event(
                {
                  type: "turn_canceled",
                  provider: "antigravity",
                  turnId: "fixture-live",
                  reason: "max_tokens",
                },
                "idle",
                {
                  type: "notification",
                  level: "warning",
                  message: "The agent stopped at its token limit.",
                  messageText: { kind: "acp.stop.max_tokens" },
                },
              )
            }
          >
            ACP 토큰 한도
          </Button>
        )}
        {stateName === "acp-feedback" && (
          <Button
            onClick={() => {
              const message = "Antigravity가 연결 오류를 보고했습니다.";
              socket?.event(
                {
                  type: "turn_failed",
                  provider: "antigravity",
                  turnId: "fixture-live",
                  error: message,
                },
                "error",
                { type: "error", message },
              );
            }}
          >
            ACP 턴 실패
          </Button>
        )}
        {stateName === "acp-feedback" && (
          <Button
            onClick={() =>
              socket?.event(
                {
                  type: "timeline",
                  provider: "antigravity",
                  turnId: "fixture-followup",
                  item: {
                    type: "assistant_message",
                    text: "백그라운드 작업이 끝나고 이어서 알립니다.",
                  },
                },
                "idle",
              )
            }
          >
            ACP 후속 답변
          </Button>
        )}
        <Button
          onClick={() =>
            socket?.event({ type: "timeline", provider: "codex", item: TRACKS_PROGRESS })
          }
        >
          할 일 진행
        </Button>
        <Button onClick={() => socket?.finishSubagent()}>하위 에이전트 완료</Button>
        {conversation.backgroundTasks ? (
          <Button onClick={() => socket?.finishBackgroundCommand()}>
            {FIXTURE_CONTROLS.finishBackgroundCommand}
          </Button>
        ) : null}
        <Button
          onClick={() => {
            workCwd.set("/fixture");
            screen.set({ kind: "files" });
          }}
        >
          파일 탐색
        </Button>
        <Button
          onClick={() => {
            screen.set(null);
            subagent.set(null);
          }}
        >
          대화로
        </Button>
        <Button onClick={() => failing.set(true)}>패널 오류</Button>
        <Button onClick={() => work.socket?.files.changeOnDisk()}>
          {FIXTURE_CONTROLS.changeOnDisk}
        </Button>
        <Button onClick={() => work.socket?.files.deleteOnDisk()}>디스크에서 지우기</Button>
        <Button
          aria-pressed={() => refuseWrites()}
          onClick={() => {
            const next = !untrack(refuseWrites);
            if (work.socket) work.socket.files.refuseWrites = next;
            refuseWrites.set(next);
          }}
        >
          {FIXTURE_CONTROLS.refuseWrites}
        </Button>
        <Button
          aria-pressed={() => holdListings()}
          onClick={() => {
            const next = !untrack(holdListings);
            if (work.socket) {
              if (next) work.socket.files.holdListings = true;
              else work.socket.files.releaseListings();
            }
            holdListings.set(next);
          }}
        >
          목록 멈춤
        </Button>
        <Button
          onClick={() => {
            if (work.socket) work.socket.files.failNextListing = true;
          }}
        >
          {FIXTURE_CONTROLS.failListing}
        </Button>
        <Hint text={reply}>
          {(trigger) => (
            <output
              aria-label="Fixture 요청"
              class="max-w-lg self-center truncate text-caption"
              {...trigger}
            >
              {() => requestKind(reply())}
            </output>
          )}
        </Hint>
      </header>
      <div class="flex min-h-0 min-w-0 flex-1">
        <SurfaceActivity.Provider value={active}>
          <div
            class="relative flex min-h-0 min-w-0 flex-1"
            inert={() => !active()}
            style={() => ({ visibility: active() ? "visible" : "hidden" })}
          >
            <RenderErrorBoundary
              scope="pane"
              surface="fixture"
              fallback={(error, retry) => (
                <PaneRenderError
                  agent
                  error={error}
                  onRetry={() => {
                    failing.set(false);
                    retry();
                  }}
                />
              )}
            >
              {() => {
                const shown = content();
                return untrack(() => {
                  if (shown === "failing") return <FailingSurface />;
                  if (shown === "settings")
                    return (
                      <div class="min-h-0 flex-1 overflow-y-auto p-4">
                        <ConversationSettingsPage />
                      </div>
                    );
                  const target = screen();
                  if (target && splitFiles)
                    return (
                      <SplitFilePanes first={target} connectSocket={connectWork} onOpen={open} />
                    );
                  if (target)
                    return (
                      <AgentWorkSurface
                        paneId={pane}
                        provider={conversation.agent.provider}
                        cwd={workCwd()}
                        target={() => screen() ?? target}
                        connectSocket={connectWork}
                        daemonId="fixture"
                        previewApi={fixturePreviewApi}
                        embeddedPreview={
                          params().has("previewResume") || params().has("nativeBrowser")
                            ? () => false
                            : undefined
                        }
                        onOpen={open}
                        onClose={() => {
                          screen.set(null);
                        }}
                      />
                    );
                  const shownSubagent = subagent();
                  return (
                    <MutationActivityContext.Provider value={activity}>
                      <section
                        aria-label="Agent Pane"
                        class="contents"
                        onFocusIn={() => paneFocused.set(true)}
                      >
                        <AgentSurface
                          focused={paneFocused}
                          paneId={pane}
                          provider={conversation.agent.provider}
                          subagentId={shownSubagent ?? undefined}
                          parentPaneId={shownSubagent ? PARENT_PANE : undefined}
                          readOnly={surface === "readonly"}
                          guest={guest}
                          connectSocket={connect}
                          onOpenWorkScreen={open}
                        />
                      </section>
                    </MutationActivityContext.Provider>
                  );
                });
              }}
            </RenderErrorBoundary>
          </div>
        </SurfaceActivity.Provider>
      </div>
    </main>
  );
}

/** The kind of the last request the fixture Host received; the whole request is in its hint, and
 * its text stays out of the Pane's own words. */
function requestKind(reply: string) {
  if (!reply) return "";
  const request = JSON.parse(reply) as { type?: string; method?: string };
  return request.type ?? request.method ?? "";
}

/** Fails the way a Pane surface missing an upstream context does, for the Pane error state. */
function FailingSurface(): Child {
  throw new Error("Invariant failed: SheetPaneHostProvider is required");
}
