import { z } from "zod";
import { AgentMessageSchema, UserMessageSenderSchema } from "./agent-message.js";
import type { JsonValue } from "./agent-types.js";
import { AgentTextSchema, tagged } from "./pane-envelope.js";
import {
  fields,
  flag,
  maybeFlag,
  maybeNumber,
  maybeText,
  numberOrNull,
  ordinal,
  severity,
  text,
  textList,
} from "./pane-fields.js";
import { AgentPermissionResponseSchema } from "./pane-requests.js";
import { unknownTimelineItemAsUnsupported } from "./unsupported-items.js";

const fromProvider = { provider: text };
const inTurn = { ...fromProvider, turnId: maybeText };

/** Whatever JSON a provider gave a tool, except null, which the fields that allow it add. */
const anyJson = z.union([flag, z.number(), text, z.array(z.unknown()), z.looseObject({})]);

const glyph = z.enum([
  "wrench",
  "square_terminal",
  "eye",
  "pencil",
  "search",
  "bot",
  "sparkles",
  "brain",
  "mic_vocal",
]);
export type ToolCallIconName = z.output<typeof glyph>;

const setupStep = z.object({
  index: ordinal,
  command: text,
  cwd: text,
  log: text.default(""),
  status: z.enum(["running", "completed", "failed"]),
  exitCode: numberOrNull,
  durationMs: z.number().nonnegative().optional(),
});

/** What a tool did, in the forms the Pane draws; any other tool is `unknown` with its raw JSON. */
const toolDetail = z.discriminatedUnion("type", [
  tagged("shell", {
    command: text,
    cwd: maybeText,
    exitCode: z.number().nullish(),
    output: maybeText,
  }),
  tagged("read", {
    filePath: text,
    content: maybeText,
    offset: maybeNumber,
    limit: maybeNumber,
  }),
  tagged("write", { filePath: text, content: maybeText }),
  tagged("edit", {
    filePath: text,
    oldString: maybeText,
    newString: maybeText,
    unifiedDiff: maybeText,
  }),
  tagged("search", {
    query: text,
    toolName: z.enum(["search", "grep", "glob", "web_search"]).optional(),
    content: maybeText,
    filePaths: textList.optional(),
    webResults: z.array(z.object({ title: text, url: text })).optional(),
    annotations: textList.optional(),
    numFiles: maybeNumber,
    numMatches: maybeNumber,
    durationMs: maybeNumber,
    durationSeconds: maybeNumber,
    truncated: maybeFlag,
    mode: z.enum(["content", "files_with_matches", "count"]).optional(),
  }),
  tagged("fetch", {
    url: text,
    prompt: maybeText,
    result: maybeText,
    code: maybeNumber,
    codeText: maybeText,
    bytes: maybeNumber,
    durationMs: maybeNumber,
  }),
  tagged("worktree_setup", {
    worktreePath: text,
    branchName: text,
    log: text,
    truncated: maybeFlag,
    commands: z.array(setupStep),
  }),
  tagged("sub_agent", {
    subAgentType: maybeText,
    description: maybeText,
    childSessionId: maybeText,
    log: maybeText,
    actions: z.array(z.object({ index: ordinal, toolName: text, summary: maybeText })).optional(),
  }),
  tagged("plain_text", {
    label: maybeText,
    labelText: AgentTextSchema,
    text: maybeText,
    icon: glyph.optional(),
  }),
  tagged("plan", { text: text }),
  tagged("image_generation", { path: maybeText }),
  tagged("unknown", {
    input: anyJson.nullable(),
    output: anyJson.nullable(),
    /** Images the call returned beside its output, as base64 data. */
    images: z.array(z.object({ mimeType: text, data: text })).optional(),
  }),
]);

type DrawnTool = Exclude<z.output<typeof toolDetail>, { type: "unknown" }>;
export type ToolCallDetail =
  | DrawnTool
  | {
      type: "unknown";
      input: unknown;
      output: unknown;
      images?: readonly { mimeType: string; data: string }[];
    };

/** A tool call as it stands: only a failed call carries an error. */
function toolCallWhen<Status extends string, Failure extends z.ZodType>(
  status: Status,
  error: Failure,
) {
  return tagged("tool_call", {
    callId: text,
    name: text,
    detail: toolDetail,
    metadata: fields.optional(),
    agentMessage: AgentMessageSchema.optional(),
    status: z.literal(status),
    error,
  });
}

const toolCall = z.discriminatedUnion("status", [
  toolCallWhen("running", z.null()),
  toolCallWhen("completed", z.null()),
  toolCallWhen("canceled", z.null()),
  toolCallWhen("failed", anyJson),
]);

type ReadToolCall = z.output<typeof toolCall>;
type CallState = ReadToolCall["status"];
type Outcome = {
  [Status in CallState]: { status: Status; error: Status extends "failed" ? unknown : null };
}[CallState];
export type ToolCallTimelineItem = Omit<ReadToolCall, "status" | "error" | "detail"> &
  Outcome & { detail: ToolCallDetail; [key: string]: unknown };

const permissionChoice = z.object({
  id: text,
  label: text,
  labelText: AgentTextSchema,
  /** What the choice does, said under its label where the agent says it. */
  description: maybeText,
  descriptionText: AgentTextSchema,
  /** The choice takes the user's words, sent as the answer's `message`; they may stay blank. */
  input: z
    .object({ placeholder: text, placeholderText: AgentTextSchema })
    .optional()
    .catch(undefined),
  behavior: z.enum(["allow", "deny"]),
  variant: z.enum(["primary", "secondary", "danger"]).optional(),
  intent: z.enum(["implement", "implement_resume", "dismiss"]).optional(),
});

const permissionRequest = z.object({
  id: text,
  ...fromProvider,
  name: text,
  kind: z.enum(["tool", "plan", "question", "mode", "other", "unsupported"]),
  title: maybeText,
  titleText: AgentTextSchema,
  description: maybeText,
  descriptionText: AgentTextSchema,
  input: fields.optional(),
  metadata: fields.optional(),
  detail: toolDetail.optional(),
  suggestions: z.array(fields).optional(),
  actions: z.array(permissionChoice).optional(),
});

/** What the agent asks the user before it goes on: a tool's permission, a plan, a question. */
export type AgentPermissionRequest = Omit<z.output<typeof permissionRequest>, "detail"> & {
  detail?: ToolCallDetail;
};
export const AgentPermissionRequestPayloadSchema: z.ZodType<AgentPermissionRequest, unknown> =
  permissionRequest;

const notice = { message: text, messageText: AgentTextSchema };

const todoEntry = z.object({
  text: text,
  completed: flag,
  id: maybeText,
  status: z.enum(["pending", "in_progress", "completed"]).optional(),
  activeForm: maybeText,
});

const timelineEntry = z.union([
  tagged("user_message", {
    text: text,
    messageId: maybeText,
    clientMessageId: maybeText,
    sender: UserMessageSenderSchema.optional(),
    images: z
      .array(z.object({ mimeType: text, omitted: maybeFlag }))
      .optional()
      .catch(undefined),
  }),
  tagged("assistant_message", { text: text, messageId: maybeText }),
  tagged("reasoning", { text: text }),
  toolCall,
  tagged("todo", { items: z.array(todoEntry) }),
  tagged("error", notice),
  tagged("turn_outcome", { outcome: z.enum(["failed", "interrupted"]) }),
  tagged("notification", {
    ...notice,
    level: severity,
    markdown: maybeFlag.catch(undefined),
  }),
  tagged("compaction", {
    status: z.enum(["loading", "completed"]),
    trigger: z.enum(["auto", "manual"]).optional(),
    preTokens: maybeNumber,
  }),
  tagged("plugin", {
    id: text,
    pluginId: text.min(1),
    kind: text,
    version: z.number(),
    data: z.unknown() as z.ZodType<JsonValue>,
  }),
  tagged("unsupported", {
    provider: maybeText,
    kind: text,
    raw: text,
    truncated: maybeFlag,
  }),
]);

type ReadEntry = z.output<typeof timelineEntry>;
export type UnsupportedTimelineItem = Extract<ReadEntry, { type: "unsupported" }>;
export type UserMessageImage = NonNullable<
  Extract<ReadEntry, { type: "user_message" }>["images"]
>[number];
export type AgentTimelineItem =
  | Exclude<ReadEntry, { type: "tool_call" | "compaction" }>
  | ToolCallTimelineItem
  | (Extract<ReadEntry, { type: "compaction" }> & Record<string, unknown>);

/** One entry of a conversation. A type this Pane does not know arrives as an unsupported item. */
export const AgentTimelineItemPayloadSchema: z.ZodType<AgentTimelineItem, unknown> = z.preprocess(
  unknownTimelineItemAsUnsupported,
  timelineEntry,
);

/** Token counts and cost, of a turn or of the session so far. Every count is optional. */
export const paneUsage = z.object({
  inputTokens: maybeNumber,
  cachedInputTokens: maybeNumber,
  outputTokens: maybeNumber,
  totalCostUsd: maybeNumber,
  contextWindowMaxTokens: maybeNumber,
  contextWindowUsedTokens: maybeNumber,
});

/** Why an agent wants the user: it finished, failed, or waits for a permission. */
export const attentionReason = z.enum(["finished", "response", "error", "permission"]);

const attentionNotification = z.object({
  title: text,
  body: text,
  data: z.object({
    serverId: text,
    workspaceId: maybeText,
    agentId: text,
    reason: attentionReason,
  }),
});

/** What happened in a Pane's agent session, in the order the Host saw it. */
export const AgentStreamEventSchema = z.discriminatedUnion("type", [
  tagged("thread_started", { ...fromProvider, sessionId: text }),
  tagged("turn_started", inTurn),
  tagged("turn_completed", { ...inTurn, usage: paneUsage.optional() }),
  tagged("turn_failed", { ...inTurn, error: text, code: maybeText, diagnostic: maybeText }),
  tagged("turn_canceled", { ...inTurn, reason: text }),
  tagged("timeline", { ...inTurn, item: AgentTimelineItemPayloadSchema }),
  tagged("permission_requested", { ...fromProvider, request: AgentPermissionRequestPayloadSchema }),
  tagged("permission_resolved", {
    ...fromProvider,
    requestId: text,
    resolution: AgentPermissionResponseSchema,
  }),
  tagged("attention_required", {
    ...fromProvider,
    reason: attentionReason,
    timestamp: text,
    shouldNotify: flag,
    notification: attentionNotification.optional(),
  }),
]);

export type AgentStreamEvent = z.output<typeof AgentStreamEventSchema>;
