import { z } from "zod";
import { AgentTextSchema, paneReply, tagged } from "./pane-envelope.js";
import {
  absentText,
  count,
  fields,
  flag,
  maybeFlag,
  maybeNumber,
  maybeText,
  text,
  textList,
  textOrNull,
  timelineDirection,
  timelineProjection,
} from "./pane-fields.js";
import { paneFileReplies } from "./pane-files.js";
import { AgentPermissionResponseSchema } from "./pane-requests.js";
import {
  AgentOptionControlSchema,
  AgentProviderNoticeSchema,
  AgentReportSchema,
  ProviderSnapshotEntrySchema,
} from "./pane-snapshot.js";
import { AgentStreamEventSchema, AgentTimelineItemPayloadSchema } from "./pane-timeline.js";

const seq = count;
const answers = { requestId: text };
const aboutPane = { ...answers, agentId: text };
const outcome = { error: textOrNull };
const fromProvider = { provider: text };
const subscribed = { subscriptionId: maybeText };
const underParent = { parentAgentId: text };
const ofSubagent = { ...underParent, subagentId: text };
const cursor = z.object({ epoch: text, seq });
const seqRange = z.object({ startSeq: seq, endSeq: seq });
const agentOrNull = AgentReportSchema.nullable();

/** Where a page of a timeline sits in it, and whether it still matches the cursor asked for. */
const timelinePage = {
  direction: timelineDirection,
  epoch: text,
  reset: flag,
  staleCursor: flag,
  gap: flag,
  window: z.object({ minSeq: seq, maxSeq: seq, nextSeq: seq }),
  hasOlder: flag,
  hasNewer: flag,
};

/** A Pane directory outside git has no branch, remote or roots. */
const outsideGit = z.object({
  cwd: text,
  isGit: z.literal(false),
  currentBranch: z.null(),
  remoteUrl: z.null(),
  mainRepoRoot: z.null(),
  worktreeRoot: z.null().default(null),
});

/** A checkout sent without its worktree root is its own worktree root. */
const insideGit = z
  .object({
    cwd: text,
    isGit: z.literal(true),
    currentBranch: textOrNull,
    remoteUrl: textOrNull,
    mainRepoRoot: textOrNull.default(null),
    worktreeRoot: maybeText,
  })
  .transform((checkout) => ({ ...checkout, worktreeRoot: checkout.worktreeRoot ?? checkout.cwd }));

/** The project and workspace an agent's directory belongs to. */
export const ProjectPlacementPayloadSchema = z.object({
  projectKey: text,
  projectName: text,
  workspaceName: absentText,
  checkout: z.discriminatedUnion("isGit", [outsideGit, insideGit]),
});
export type ProjectPlacementPayload = z.output<typeof ProjectPlacementPayloadSchema>;

/** A subagent the provider started inside a Pane's agent, possibly inside another subagent. */
export const ProviderSubagentDescriptorPayloadSchema = z.object({
  id: text,
  ...underParent,
  ...fromProvider,
  parentSubagentId: absentText,
  status: z.enum(["running", "completed", "failed", "canceled"]),
  title: textOrNull,
  description: textOrNull,
  createdAt: text,
  updatedAt: text,
  toolCallId: textOrNull,
  cwd: absentText,
  subtitle: absentText,
  titleText: AgentTextSchema,
  subtitleText: AgentTextSchema,
});
export type ProviderSubagentDescriptorPayload = z.output<
  typeof ProviderSubagentDescriptorPayloadSchema
>;

/** The payloads of the Host's `status` messages that answer a create or a refresh. */
export const AgentCreatedSchema = z.object({
  ...aboutPane,
  status: z.literal("agent_created"),
  agent: AgentReportSchema,
});
export const AgentCreateFailedSchema = z.object({
  ...answers,
  status: z.literal("agent_create_failed"),
  error: text,
  errorCode: maybeText,
});
export const AgentRefreshedSchema = z.object({
  ...aboutPane,
  status: z.literal("agent_refreshed"),
  timelineSize: maybeNumber,
});

/** Whether the Host took a settings change, with a note when it applies later. */
const settingsAnswer = {
  ...aboutPane,
  ...outcome,
  accepted: flag,
  notice: AgentProviderNoticeSchema.nullable().optional(),
};

const placed = { item: AgentTimelineItemPayloadSchema, timestamp: text.nullable() };

/** A retained row of a Pane's timeline, and the recorded rows it was projected from. */
const projectedRow = z.object({
  ...fromProvider,
  ...placed,
  turnId: maybeText,
  seqStart: seq,
  seqEnd: seq,
  sourceSeqRanges: z.array(seqRange),
  collapsed: z.array(z.enum(["assistant_merge", "reasoning_merge", "tool_lifecycle", "identity"])),
});

const subagentRow = z.object({
  ...placed,
  seq,
  seqStart: seq.optional(),
  seqEnd: seq.optional(),
  sourceSeqRanges: z.array(seqRange).optional(),
});

/** A change to a Pane's subagents, pushed while the Pane follows them. */
const subagentUpdate = z.discriminatedUnion("kind", [
  z.object({
    ...subscribed,
    kind: z.literal("upsert"),
    subagent: ProviderSubagentDescriptorPayloadSchema,
  }),
  z.object({
    ...subscribed,
    kind: z.literal("timeline"),
    ...ofSubagent,
    ...fromProvider,
    epoch: text,
    seq,
    ...placed,
  }),
  z.object({ ...subscribed, kind: z.literal("remove"), ...ofSubagent }),
]);

/** A provider command the composer offers after `/`. A kind this Pane does not know is a command. */
const slashCommand = z.object({
  name: text,
  description: text,
  argumentHint: text,
  kind: z.enum(["command", "skill"]).optional().catch("command"),
});

/** Every message the Host sends a Pane, by its `type`. */
export const HostMessageSchema = z.discriminatedUnion("type", [
  ...paneFileReplies,
  tagged("status", { payload: z.looseObject({ status: text }) }),
  paneReply("rpc_error", {
    ...answers,
    requestType: maybeText,
    error: text,
    code: maybeText,
  }),
  paneReply("agent_stream", {
    ...subscribed,
    agentId: text,
    event: AgentStreamEventSchema,
    timestamp: text,
    seq: seq.optional(),
    epoch: maybeText,
  }),
  paneReply("agent_archived", { ...aboutPane, archivedAt: text }),
  paneReply("agent.config.apply.response", settingsAnswer),
  paneReply("set_agent_mode_response", settingsAnswer),
  paneReply("set_agent_model_response", settingsAnswer),
  paneReply("set_agent_thinking_response", settingsAnswer),
  paneReply("agent.rewind.response", { ...aboutPane, ...outcome, ok: flag }),
  paneReply("agent.task.stop.response", { ...aboutPane, ...outcome, ok: flag }),
  paneReply("agent_permission_resolved", {
    ...aboutPane,
    ...subscribed,
    resolution: AgentPermissionResponseSchema,
  }),
  paneReply("agent.timeline.search.response", {
    ...aboutPane,
    ...outcome,
    epoch: text,
    locations: z.array(
      z.object({
        seq,
        role: z.enum(["user", "assistant"]),
        count: seq.positive(),
      }),
    ),
    nextCursor: seq.nullable(),
  }),
  paneReply("cancel_agent_response", {
    ...aboutPane,
    agent: agentOrNull,
    error: absentText,
  }),
  paneReply("clear_agent_attention_response", {
    ...answers,
    agentId: z.union([text, textList]),
    agents: z.array(AgentReportSchema),
  }),
  paneReply("fetch_agent_timeline_response", {
    ...aboutPane,
    ...outcome,
    ...timelinePage,
    agent: agentOrNull,
    projection: timelineProjection,
    startCursor: cursor.nullable(),
    endCursor: cursor.nullable(),
    mergeWindow: maybeFlag,
    entries: z.array(projectedRow),
  }),
  paneReply("get_providers_snapshot_response", {
    ...answers,
    cwd: maybeText,
    entries: z.array(ProviderSnapshotEntrySchema),
    generatedAt: text,
  }),
  paneReply("refresh_providers_snapshot_response", { ...answers, acknowledged: flag }),
  paneReply("provider.controls.list.response", {
    ...answers,
    ...fromProvider,
    controls: z.array(AgentOptionControlSchema).optional(),
    options: fields.optional(),
    fetchedAt: text,
    error: absentText,
  }),
  paneReply("list_commands_response", {
    ...aboutPane,
    ...outcome,
    commands: z.array(slashCommand),
  }),
  paneReply("agent.provider_subagents.list.response", {
    ...answers,
    ...outcome,
    ...underParent,
    subagents: z.array(ProviderSubagentDescriptorPayloadSchema),
  }),
  paneReply("agent.provider_subagents.timeline.get.response", {
    ...answers,
    ...outcome,
    ...timelinePage,
    ...ofSubagent,
    provider: textOrNull,
    projection: z.literal("projected").optional(),
    startCursor: cursor.nullish(),
    endCursor: cursor.nullish(),
    rows: z.array(subagentRow),
  }),
  tagged("agent.provider_subagents.update", { payload: subagentUpdate }),
]);

export type HostMessage = z.output<typeof HostMessageSchema>;
