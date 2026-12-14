import { z } from "zod";
import { agentAttachments } from "./pane-attachments.js";
import { tagged } from "./pane-envelope.js";
import {
  absentText,
  count,
  entryKind,
  explorerMode,
  fields,
  maybeFlag,
  maybeText,
  ordinal,
  text,
  textList,
  textOrNull,
  timelineDirection,
} from "./pane-fields.js";

const ofPane = { agentId: text };
const inDirectory = { cwd: text };
const ofFile = { ...inDirectory, path: text };

/** A Pane's request to the Host, whose answer repeats its `requestId`. */
function request<Type extends string, Shape extends z.ZodRawShape>(type: Type, shape: Shape) {
  return tagged(type, { requestId: text, ...shape });
}

/** A page of a timeline: the newest rows, or the rows before or after a row. */
const timelinePage = {
  direction: timelineDirection.optional(),
  cursor: z.object({ epoch: text, seq: count }).optional(),
  limit: count.optional(),
};

const prompt = {
  images: z.array(z.object({ data: text, mimeType: text })).optional(),
  attachments: agentAttachments,
};

/** The provider, directory and settings an agent starts with, or a draft would start with. */
const providerSettings = {
  provider: text,
  ...inDirectory,
  modeId: maybeText,
  model: maybeText,
  thinkingOptionId: maybeText,
  providerOptions: fields.optional(),
  featureValues: fields.optional(),
};

export const paneStartConfig = z.object({
  ...providerSettings,
  title: text.trim().min(1).max(200).nullish(),
});

/** Settings to change on a running agent; what is left out stays. */
const settingsChange = z.object({
  modelId: absentText,
  modeId: maybeText,
  thinkingOptionId: absentText,
  options: fields.optional(),
});

const named = text.min(1);

/** The user's answer to a permission request: allow, maybe with changes, or deny. */
export const AgentPermissionResponseSchema = z.discriminatedUnion("behavior", [
  z.object({
    behavior: z.literal("allow"),
    selectedActionId: maybeText,
    updatedInput: fields.optional(),
    updatedPermissions: z.array(fields).optional(),
  }),
  z.object({
    behavior: z.literal("deny"),
    selectedActionId: maybeText,
    message: maybeText,
    interrupt: maybeFlag,
  }),
]);

/** What a message sent during a turn does to it: stop it, or join it. */
export const ActiveTurnBehaviorSchema = z.enum(["interrupt", "steer"]);
export type ActiveTurnBehavior = z.output<typeof ActiveTurnBehaviorSchema>;

const createAgent = request("create_agent_request", {
  config: paneStartConfig,
  ...prompt,
  initialPrompt: maybeText,
  clientMessageId: maybeText,
  idempotencyKey: text.min(1).max(512).optional(),
  workspaceId: maybeText,
});

export type CreateAgentRequestMessage = z.output<typeof createAgent>;

export const PaneRequestSchema = z.discriminatedUnion("type", [
  createAgent,
  request("archive_agent_request", ofPane),
  request("refresh_agent_request", ofPane),
  request("cancel_agent_request", { ...ofPane, requestId: maybeText }),
  request("clear_agent_attention", {
    agentId: z.union([text, textList]),
    requestId: maybeText,
  }),
  request("send_agent_message_request", {
    ...ofPane,
    ...prompt,
    text: text,
    messageId: maybeText,
    sessionMode: maybeText,
    sourceAgentId: named.optional(),
    sourceAgentServerId: named.optional(),
    activeTurnBehavior: ActiveTurnBehaviorSchema.optional(),
  }),
  request("agent_permission_response", { ...ofPane, response: AgentPermissionResponseSchema }),
  request("set_agent_mode_request", { ...ofPane, modeId: text }),
  request("set_agent_model_request", { ...ofPane, modelId: textOrNull }),
  request("set_agent_thinking_request", { ...ofPane, thinkingOptionId: textOrNull }),
  request("agent.config.apply.request", { ...ofPane, config: settingsChange }),
  request("agent.rewind.request", {
    ...ofPane,
    messageId: text,
    mode: z.enum(["conversation", "files", "both"]),
  }),
  request("agent.task.stop.request", { ...ofPane, taskId: text }),
  request("agent.timeline.search.request", {
    ...ofPane,
    query: text,
    cursor: count.optional(),
  }),
  request("agent.provider_subagents.list.request", { parentAgentId: text }),
  request("agent.provider_subagents.timeline.get.request", {
    ...timelinePage,
    parentAgentId: text,
    subagentId: text,
  }),
  request("get_providers_snapshot_request", { cwd: maybeText }),
  request("refresh_providers_snapshot_request", {
    cwd: maybeText,
    providers: textList.optional(),
  }),
  request("provider.controls.list.request", { draftConfig: z.object(providerSettings) }),
  request("list_commands_request", {
    ...ofPane,
    draftConfig: z.object(providerSettings).optional(),
  }),
  request("directory_suggestions_request", {
    cwd: maybeText,
    query: text,
    includeDirectories: maybeFlag,
    includeFiles: maybeFlag,
    matchMode: z.enum(["fuzzy", "suffix"]).optional(),
    limit: ordinal.max(100).optional(),
  }),
  request("file_explorer_request", {
    cwd: text,
    path: maybeText,
    mode: explorerMode,
    acceptBinary: maybeFlag,
    maxBytes: ordinal.optional(),
  }),
  request("fs.file.subscribe.request", { ...ofFile, subscriptionId: maybeText }),
  request("fs.file.unsubscribe.request", { subscriptionId: text }),
  request("fs.file.write.request", {
    ...ofFile,
    content: text,
    contentEncoding: z.enum(["utf-8", "base64"]).optional(),
    expectedModifiedAt: text,
    expectedRevision: maybeText,
  }),
  request("fs.entry.create.request", {
    ...inDirectory,
    parentPath: text,
    name: text,
    kind: entryKind,
  }),
  request("fs.entry.rename.request", { ...ofFile, name: text }),
  request("fs.entry.duplicate.request", ofFile),
  request("fs.entry.delete.request", ofFile),
  request("file_download_token_request", { ...ofFile, preview: z.boolean().optional() }),
]);

export type PaneRequest = z.output<typeof PaneRequestSchema>;
