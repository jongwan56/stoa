/**
 * What a Pane asks its Host, and how the answers find their way back.
 *
 * The Pane's controller carries each request to the Host and hands every message the Host sends
 * to `deliver`. An answer names the request it answers by `requestId`, so a request waits under
 * that ID until its answer, the Host's refusal, its time limit or the end of the connection. A
 * reconnect starts a new round: whatever waited in the last one fails, and the Pane's file watches
 * subscribe again.
 */
import { toErrorMessage } from "@stoa/agent-core/request-error";
import type { AgentProvider, AgentSessionConfig } from "@stoa/agent-protocol/agent-types";
import {
  AgentCreatedSchema,
  AgentCreateFailedSchema,
  AgentRefreshedSchema,
  type HostMessage,
  HostMessageSchema,
  type PaneRequest,
  PaneRequestSchema,
} from "@stoa/agent-protocol/pane-wire";
import type { ChosenFile } from "./attachments/selected-file";
import { FileWatches } from "./file-watches";
import { text } from "./i18n/text";
import { readModelCatalog } from "./model-catalog";

type RequestType = PaneRequest["type"];
type MessageType = HostMessage["type"];
type RequestOf<Type extends RequestType> = Extract<PaneRequest, { type: Type }>;
/** A request's own fields, without its type and the ID the client gives it. */
type FieldsOf<Type extends RequestType> = Omit<RequestOf<Type>, "type" | "requestId">;

/** The payload of the Host's message of `type`. */
export type Answer<Type extends MessageType> =
  Extract<HostMessage, { type: Type }> extends { payload: infer Payload } ? Payload : never;

type SendRequest = RequestOf<"send_agent_message_request">;

/** The message that answers each request the client sends. A prompt goes through the Pane's
 * channel instead, and its receipt answers it. */
const ANSWERED_BY = {
  create_agent_request: "status",
  refresh_agent_request: "status",
  archive_agent_request: "agent_archived",
  clear_agent_attention: "clear_agent_attention_response",
  cancel_agent_request: "cancel_agent_response",
  agent_permission_response: "agent_permission_resolved",
  set_agent_mode_request: "set_agent_mode_response",
  set_agent_model_request: "set_agent_model_response",
  set_agent_thinking_request: "set_agent_thinking_response",
  "agent.config.apply.request": "agent.config.apply.response",
  "agent.rewind.request": "agent.rewind.response",
  "agent.task.stop.request": "agent.task.stop.response",
  "agent.timeline.search.request": "agent.timeline.search.response",
  "agent.provider_subagents.list.request": "agent.provider_subagents.list.response",
  "agent.provider_subagents.timeline.get.request": "agent.provider_subagents.timeline.get.response",
  get_providers_snapshot_request: "get_providers_snapshot_response",
  refresh_providers_snapshot_request: "refresh_providers_snapshot_response",
  "provider.controls.list.request": "provider.controls.list.response",
  list_commands_request: "list_commands_response",
  directory_suggestions_request: "directory_suggestions_response",
  file_explorer_request: "file_explorer_response",
  "fs.file.subscribe.request": "fs.file.subscribe.response",
  "fs.file.unsubscribe.request": "fs.file.unsubscribe.response",
  "fs.file.write.request": "fs.file.write.response",
  "fs.entry.create.request": "fs.entry.create.response",
  "fs.entry.rename.request": "fs.entry.rename.response",
  "fs.entry.duplicate.request": "fs.entry.duplicate.response",
  "fs.entry.delete.request": "fs.entry.delete.response",
  file_download_token_request: "file_download_token_response",
} as const satisfies Partial<Record<RequestType, MessageType>>;
type Asked = keyof typeof ANSWERED_BY;
type AnswerTo<Type extends Asked> = Answer<(typeof ANSWERED_BY)[Type]>;

/** How a prompt goes: its ID, what it does to a running turn, and what it carries. */
export type SendMessageOptions = Partial<
  Pick<
    SendRequest,
    | "messageId"
    | "activeTurnBehavior"
    | "sourceAgentId"
    | "sourceAgentServerId"
    | "sessionMode"
    | "images"
    | "attachments"
  >
>;

/** A draft's new agent: how it starts, in which Workspace, and its first prompt. */
export interface NewAgentInput {
  config: AgentSessionConfig;
  workspaceId: string;
  initialPrompt?: string;
  clientMessageId?: string;
  images?: RequestOf<"create_agent_request">["images"];
  attachments?: RequestOf<"create_agent_request">["attachments"];
  /** The draft's own name for this attempt; the Host does not take it. */
  idempotencyKey?: string;
}

/** A file the Host read, its bytes decoded. */
export interface HostFile {
  path: string;
  bytes: Uint8Array;
  mime: string;
  size: number;
  kind: NonNullable<Answer<"file_explorer_response">["file"]>["kind"];
  modifiedAt: string;
  revision?: string;
}

/** A file to store on the Host. */
export interface HostUpload extends ChosenFile {
  signal?: AbortSignal;
  progress?: (sent: number) => void;
}

export type HostUploadAnswer = Answer<"file.upload.response">;
export type TimelineSearchResult = Answer<"agent.timeline.search.response">;

type SubagentPage = Answer<"agent.provider_subagents.timeline.get.response">;
/** Which page of a subagent's conversation to read, and how long to wait for it. */
export interface SubagentPageQuery {
  direction?: SubagentPage["direction"];
  cursor?: { epoch: string; seq: number };
  limit?: number;
  timeout?: number;
}

/** How the client reaches its Host; the Pane's controller provides it. */
export interface ClientRoute {
  /** Carries a request to the Host. `current` turns false once its answer would be stale. */
  dispatch(request: PaneRequest, current: () => boolean): Promise<void>;
  /** Hands a prompt to the Pane's channel, which keeps it until the Host has it. */
  submit(request: SendRequest): Promise<void>;
  upload(input: HostUpload): Promise<HostUploadAnswer>;
  /** What the Pane's Host offers, by name. */
  features(): Readonly<Record<string, boolean>>;
}

/** What a request waits for: how long, which answer of its type is its own, and what to do with it. */
interface Wait<Payload> {
  timeout?: number;
  matches?(payload: Payload): boolean;
  received?(payload: Payload): void;
}

interface Waiter {
  type: Asked;
  reply: MessageType;
  /** Takes the answer if it is this request's; false leaves the request waiting. */
  take(payload: unknown): boolean;
  fail(error: Error): void;
}

/** Why a request got no answer: the Pane lost its Host, or the Host took too long. */
type Unanswered = "DAEMON_CONNECTION_LOST" | "DAEMON_REQUEST_TIMEOUT";

/** The Pane lost its Host, or the Host did not answer in time. */
export class PaneConnectionError extends Error {
  constructor(
    message: string,
    readonly code: Unanswered = "DAEMON_CONNECTION_LOST",
  ) {
    super(message);
    this.name = "PaneConnectionError";
  }
}

/** The Host refused a request, or could not be asked. */
class PaneRequestError extends Error {
  constructor(
    readonly requestId: string,
    readonly userMessage: string,
    readonly requestType: string,
    readonly code?: string,
  ) {
    // The request's type stays in the text, so a refusal shown to the user says what was refused.
    super(`${userMessage} requestType=${requestType}${code ? ` code=${code}` : ""}`);
    this.name = "PaneRequestError";
  }
}

function connectionLost() {
  return new PaneConnectionError(text("common.errors.hostConnectionLost"));
}

/** Throws the error an answer carries, or `fallback` when it has none but still failed. */
function throwIfFailed(answer: { error?: string | null }, fallback?: string) {
  const reason = answer.error || fallback;
  if (reason) throw new Error(reason);
}

/** A settings change the Host took, with the note it left; a refusal throws. */
function applied(
  answer: Answer<"set_agent_mode_response">,
  refusal: string,
): Answer<"set_agent_mode_response">["notice"] | null {
  if (!answer.accepted) throwIfFailed(answer, refusal);
  return answer.notice ?? null;
}

function decodedBytes(file: NonNullable<Answer<"file_explorer_response">["file"]>) {
  if (!file.content) return new Uint8Array();
  if (file.encoding === "base64")
    return Uint8Array.from(atob(file.content), (c) => c.charCodeAt(0));
  if (file.encoding === "utf-8") return new TextEncoder().encode(file.content);
  return new Uint8Array();
}

function requestIdOf(message: HostMessage): string | undefined {
  if (!("payload" in message)) return undefined;
  const id = (message.payload as { requestId?: unknown }).requestId;
  return typeof id === "string" ? id : undefined;
}

/** One Pane's requests to its Host, and the file watches it owns. Its controller owns the socket. */
export class StoaDaemonClient {
  private open = false;
  private closed = false;
  /** Counts connections, so an answer meant for an earlier one is not taken as current. */
  private round = 0;
  private readonly waiting = new Map<string, Waiter>();
  private readonly watches = new FileWatches({
    open: (file, subscriptionId, accept) =>
      this.ask(
        "fs.file.subscribe.request",
        { ...file, subscriptionId },
        {
          matches: (answer) => answer.subscriptionId === subscriptionId,
          received: (answer) => accept(answer.initial),
        },
      ),
    close: (subscriptionId) => this.ask("fs.file.unsubscribe.request", { subscriptionId }),
  });

  constructor(private readonly route: ClientRoute) {}

  get isConnected() {
    return this.open;
  }

  async connect() {
    if (this.closed) throw connectionLost();
    if (this.open) return;
    this.open = true;
    this.watches.connect();
  }

  disconnect() {
    if (!this.open) return;
    this.open = false;
    this.round++;
    this.watches.disconnect();
    for (const waiter of [...this.waiting.values()]) waiter.fail(connectionLost());
  }

  async close() {
    this.closed = true;
    this.disconnect();
    await this.watches.close();
  }

  /** Takes a message from the Host: an answer to a waiting request, or a watched file's change. */
  deliver(input: unknown) {
    if (!this.open) return;
    const parsed = HostMessageSchema.safeParse(input);
    if (!parsed.success) return;
    const message = parsed.data;
    const requestId = requestIdOf(message);
    const waiter = requestId === undefined ? undefined : this.waiting.get(requestId);
    if (waiter && message.type === "rpc_error") {
      const { error, requestType, code } = message.payload;
      // A refusal of another request that happens to share the ID leaves this one waiting.
      if (!requestType || requestType === waiter.type) {
        waiter.fail(
          new PaneRequestError(message.payload.requestId, error, requestType ?? waiter.type, code),
        );
        return;
      }
    }
    if (waiter?.reply === message.type && waiter.take(message.payload)) return;
    if (message.type === "fs.file.update")
      this.watches.receive(message.payload.subscriptionId, message.payload.version);
  }

  /** Sends a request and waits for its answer. */
  private async ask<Type extends Asked>(
    type: Type,
    fields: Record<string, unknown>,
    { timeout = 60_000, matches, received }: Wait<AnswerTo<Type>> = {},
  ): Promise<AnswerTo<Type>> {
    if (!this.open) throw connectionLost();
    const requestId = typeof fields.requestId === "string" ? fields.requestId : crypto.randomUUID();
    if (this.waiting.has(requestId)) throw new Error(text("common.errors.requestInProgress"));
    const request = PaneRequestSchema.parse({ ...fields, type, requestId });
    const round = this.round;
    return await new Promise<AnswerTo<Type>>((resolve, reject) => {
      const finish = () => {
        clearTimeout(limit);
        if (this.waiting.get(requestId) === waiter) this.waiting.delete(requestId);
      };
      const waiter: Waiter = {
        type,
        reply: ANSWERED_BY[type],
        fail(error) {
          finish();
          reject(error);
        },
        take(payload) {
          const answer = payload as AnswerTo<Type>;
          if (matches && !matches(answer)) return false;
          finish();
          try {
            received?.(answer);
            resolve(answer);
          } catch (error) {
            reject(error);
          }
          return true;
        },
      };
      const limit = setTimeout(
        () =>
          waiter.fail(
            new PaneConnectionError(text("common.errors.hostTimeout"), "DAEMON_REQUEST_TIMEOUT"),
          ),
        timeout,
      );
      this.waiting.set(requestId, waiter);
      this.route
        .dispatch(request, () => this.round === round && !this.closed)
        .catch((error: unknown) => {
          if (this.waiting.get(requestId) !== waiter) return;
          const reason = toErrorMessage(error);
          waiter.fail(new PaneRequestError(requestId, reason, type));
        });
    });
  }

  /** Sends a prompt. The Pane's channel owns it from here, through reconnects, until the Host
   * has it. */
  async sendAgentMessage(agentId: string, text: string, options: SendMessageOptions = {}) {
    const request = PaneRequestSchema.parse({
      ...options,
      type: "send_agent_message_request",
      requestId: crypto.randomUUID(),
      agentId,
      text,
      messageId: options.messageId ?? crypto.randomUUID(),
    }) as SendRequest;
    await this.route.submit(request);
  }

  uploadFile(input: HostUpload) {
    return this.route.upload(input);
  }

  /** Starts a draft's agent with its first prompt; the Host's refusal throws. */
  async createAgent({
    config,
    workspaceId,
    initialPrompt,
    clientMessageId,
    images,
    attachments,
  }: NewAgentInput) {
    if (!config.provider || !config.cwd) throw new Error("createAgent requires provider and cwd");
    const status = await this.ask(
      "create_agent_request",
      {
        config,
        workspaceId,
        clientMessageId,
        initialPrompt: initialPrompt || undefined,
        images: images?.length ? images : undefined,
        attachments: attachments?.length ? attachments : undefined,
      },
      { matches: ({ status }) => status === "agent_created" || status === "agent_create_failed" },
    );
    const failed = AgentCreateFailedSchema.safeParse(status);
    if (failed.success) throw new Error(failed.data.error);
    return AgentCreatedSchema.parse(status).agent;
  }

  /** Ends the agent's session: its Pane closes, or gives its place to a draft. */
  async archiveAgent(agentId: string) {
    const { archivedAt } = await this.ask("archive_agent_request", { agentId });
    return { archivedAt };
  }

  async refreshAgent(agentId: string) {
    const status = await this.ask(
      "refresh_agent_request",
      { agentId },
      {
        matches: (answer) => AgentRefreshedSchema.safeParse(answer).success,
      },
    );
    return AgentRefreshedSchema.parse(status);
  }

  async clearAgentAttention(agentId: string | string[]) {
    await this.ask("clear_agent_attention", { agentId });
  }

  async searchAgentTimeline(query: { agentId: string; query: string; cursor?: number }) {
    const found = await this.ask("agent.timeline.search.request", query);
    throwIfFailed(found);
    return found;
  }

  async listProviderSubagents(parentAgentId: string) {
    const list = await this.ask("agent.provider_subagents.list.request", { parentAgentId });
    throwIfFailed(list);
    return list;
  }

  async fetchProviderSubagentTimeline(
    parentAgentId: string,
    subagentId: string,
    { timeout, ...page }: SubagentPageQuery = {},
  ) {
    if (!this.route.features().projectedSubagentTimeline)
      throw new Error(text("subagents.updateHostToView"));
    const found = await this.ask(
      "agent.provider_subagents.timeline.get.request",
      { parentAgentId, subagentId, ...page },
      { timeout },
    );
    throwIfFailed(found);
    return found;
  }

  async rewindAgent(agentId: string, messageId: string, mode: "conversation" | "files" | "both") {
    const rewound = await this.ask("agent.rewind.request", { agentId, messageId, mode });
    if (!rewound.ok) throwIfFailed(rewound, text("rewind.errors.failed"));
    return rewound;
  }

  /** Stops one of the agent's subagents or background commands; the agent itself goes on. */
  async stopTask(agentId: string, taskId: string) {
    const stopped = await this.ask("agent.task.stop.request", { agentId, taskId });
    if (!stopped.ok) throwIfFailed(stopped, "Task stop failed");
  }

  async cancelAgent(agentId: string) {
    throwIfFailed(await this.ask("cancel_agent_request", { agentId }));
  }

  /** Answers the agent's question or approval `requestId` and waits until the Host settles it. */
  respondToPermissionAndWait(
    agentId: string,
    requestId: string,
    response: RequestOf<"agent_permission_response">["response"],
    timeout = 15_000,
  ) {
    return this.ask(
      "agent_permission_response",
      { agentId, requestId, response },
      { timeout, matches: (resolved) => resolved.agentId === agentId },
    );
  }

  async setAgentMode(agentId: string, modeId: string) {
    const answer = await this.ask("set_agent_mode_request", { agentId, modeId });
    return applied(answer, "setAgentMode rejected");
  }

  async setAgentModel(agentId: string, modelId: string | null) {
    const answer = await this.ask("set_agent_model_request", { agentId, modelId });
    applied(answer, "setAgentModel rejected");
  }

  async setAgentThinkingOption(agentId: string, thinkingOptionId: string | null) {
    const answer = await this.ask("set_agent_thinking_request", { agentId, thinkingOptionId });
    return applied(answer, "setAgentThinkingOption rejected");
  }

  async setAgentOptions(agentId: string, options: Record<string, unknown>) {
    const answer = await this.ask("agent.config.apply.request", { agentId, config: { options } });
    return applied(answer, "applyAgentConfig rejected");
  }

  /** The agent's slash commands, or a draft's agent's when `draftConfig` names it. */
  listCommands(query: FieldsOf<"list_commands_request">) {
    return this.ask("list_commands_request", query);
  }

  listProviderControls(draftConfig: FieldsOf<"provider.controls.list.request">["draftConfig"]) {
    return this.ask("provider.controls.list.request", { draftConfig }, { timeout: 90_000 });
  }

  /** The agents the Host can start, with each one's models read into the Pane's catalog. */
  async getProvidersSnapshot(where: { cwd?: string } = {}) {
    const snapshot = await this.ask("get_providers_snapshot_request", where);
    const entries = snapshot.entries.map((entry) =>
      entry.models ? { ...entry, models: readModelCatalog(entry.models) } : entry,
    );
    return { ...snapshot, entries };
  }

  refreshProvidersSnapshot(which: { cwd?: string; providers?: AgentProvider[] }) {
    return this.ask("refresh_providers_snapshot_request", which, { timeout: 120_000 });
  }

  getDirectorySuggestions(query: FieldsOf<"directory_suggestions_request">) {
    return this.ask("directory_suggestions_request", query);
  }

  async listDirectory(cwd: string, path: string) {
    const listed = await this.ask("file_explorer_request", { cwd, path, mode: "list" });
    throwIfFailed(listed);
    if (!listed.directory) throw new Error("Directory listing unavailable.");
    return listed.directory;
  }

  async readFile(cwd: string, path: string, maxBytes?: number): Promise<HostFile> {
    const read = await this.ask("file_explorer_request", {
      cwd,
      path,
      mode: "file",
      ...(maxBytes === undefined ? {} : { maxBytes }),
    });
    throwIfFailed(read);
    const { file } = read;
    if (!file) throw new Error("File unavailable.");
    return {
      bytes: decodedBytes(file),
      path: file.path,
      mime: file.mimeType ?? "application/octet-stream",
      size: file.size,
      kind: file.kind,
      modifiedAt: file.modifiedAt,
      revision: file.revision,
    };
  }

  /** Watches a file on the Host; the watch survives reconnects under a new ID each time. */
  subscribeFile(
    file: { cwd: string; path: string; signal?: AbortSignal },
    changed: (version: Answer<"fs.file.update">["version"]) => void,
  ) {
    return this.watches.subscribe(file, changed);
  }

  async writeFile(write: FieldsOf<"fs.file.write.request">) {
    return (await this.ask("fs.file.write.request", write)).result;
  }

  createFileEntry(entry: FieldsOf<"fs.entry.create.request">) {
    return this.ask("fs.entry.create.request", entry);
  }

  renameFileEntry(entry: FieldsOf<"fs.entry.rename.request">) {
    return this.ask("fs.entry.rename.request", entry);
  }

  duplicateFileEntry(entry: FieldsOf<"fs.entry.duplicate.request">) {
    return this.ask("fs.entry.duplicate.request", entry);
  }

  deleteFileEntry(entry: FieldsOf<"fs.entry.delete.request">) {
    return this.ask("fs.entry.delete.request", entry);
  }

  requestDownloadToken(cwd: string, path: string, preview = false) {
    return this.ask(
      "file_download_token_request",
      preview ? { cwd, path, preview } : { cwd, path },
    );
  }
}
