import { z } from "zod";
import type { JsonValue } from "./agent-types.js";
import { AgentTextSchema, tagged } from "./pane-envelope.js";
import {
  absentText,
  count,
  fields,
  flag,
  maybeFlag,
  maybeNumber,
  maybeText,
  numberOrNull,
  severity,
  stringMap,
  text,
  textList,
  textOrNull,
} from "./pane-fields.js";
import {
  AgentPermissionRequestPayloadSchema,
  attentionReason,
  paneUsage,
} from "./pane-timeline.js";

const fromProvider = { provider: text };
const labelled = { label: text, description: maybeText };
const shown = { icon: maybeText, tooltip: maybeText };

/** One of a provider's modes, such as plan or accept-edits. */
export const paneMode = z.object({
  id: text,
  ...labelled,
  icon: maybeText,
  colorTier: maybeText,
});

/** A model's thinking level. */
export const paneModelOption = z.object({
  id: text,
  ...labelled,
  isDefault: maybeFlag,
  metadata: fields.optional(),
});

export const paneModel = z.object({
  ...fromProvider,
  id: text,
  ...labelled,
  aliases: textList.optional(),
  isSelectable: maybeFlag,
  isDefault: maybeFlag,
  metadata: fields.optional(),
  contextWindowMaxTokens: maybeNumber,
  thinkingOptions: z.array(paneModelOption).optional(),
  defaultThinkingOptionId: maybeText,
});

/** A provider setting the Pane offers beside the model, mode and thinking level. */
const control = { key: text, ...labelled, ...shown, inheritsSettings: maybeFlag };
export const AgentOptionChoiceSchema = z.object({ value: text, ...labelled });
export const AgentOptionToggleControlSchema = tagged("toggle", {
  ...control,
  defaultValue: maybeFlag,
});
export const AgentOptionSelectControlSchema = tagged("select", {
  ...control,
  desktopTrigger: z.enum(["icon", "label"]).optional(),
  defaultValue: maybeText,
  choices: z.array(AgentOptionChoiceSchema),
});
export const AgentOptionControlSchema = z.discriminatedUnion("type", [
  AgentOptionToggleControlSchema,
  AgentOptionSelectControlSchema,
]);

/** A provider in the Host's catalog, with the models and modes it offers. */
export const ProviderSnapshotEntrySchema = z.object({
  ...fromProvider,
  status: z.enum(["ready", "loading", "error", "unavailable"]),
  enabled: flag.default(true),
  source: z.enum(["builtin", "custom"]).optional(),
  error: maybeText,
  models: z.array(paneModel).optional(),
  modes: z.array(paneMode).optional(),
  fetchedAt: maybeText,
  label: maybeText,
  description: maybeText,
  iconSvg: maybeText,
  defaultModeId: absentText,
  imageMimeTypes: textList.optional().catch(undefined),
  supportsNativeSettings: maybeFlag,
});

/** A note the Host attaches to an accepted settings change. */
export const AgentProviderNoticeSchema = z.object({
  type: severity,
  message: text,
  messageText: AgentTextSchema,
});

/** What the agent's provider can do. A newer Host may add flags; they stay booleans. */
export const paneCapabilities = z
  .object({
    supportsStreaming: flag,
    supportsSessionPersistence: flag,
    supportsSessionListing: maybeFlag,
    supportsDynamicModes: flag,
    supportsMcpServers: flag,
    supportsReasoningStream: flag,
    supportsToolInvocations: flag,
    supportsRewindConversation: flag.default(false),
    supportsRewindFiles: flag.default(false),
    supportsRewindBoth: flag.default(false),
    supportsNativeSettings: maybeFlag,
  })
  .catchall(flag);

/** The provider's own session an agent resumes from. */
export const paneIdentity = z.object({
  ...fromProvider,
  sessionId: text,
  nativeHandle: maybeText,
  metadata: fields.optional(),
});

/** What the running session reports it uses. */
export const paneRuntime = z.object({
  ...fromProvider,
  sessionId: textOrNull,
  model: absentText,
  thinkingOptionId: absentText,
  modeId: absentText,
  extra: fields.optional(),
});

/** The provider's word on a turn still in progress, such as a slow request. */
export const paneTurnStatus = z.object({ message: text, detail: textOrNull });

/** The provider's retry of a turn's failed request. */
export const paneTurnRetry = z.object({
  attempt: z.number(),
  maxRetries: z.number(),
  retryAt: text,
  errorStatus: numberOrNull,
  error: textOrNull,
});

const runningTurn = z.object({
  turnId: text,
  startedAt: textOrNull,
  status: paneTurnStatus.optional(),
  retry: paneTurnRetry.optional(),
});

/** How near the account is to a usage limit. */
export const paneUsageWarning = z.object({
  limit: text,
  percentUsed: numberOrNull,
  thresholdPercent: numberOrNull,
  resetsAt: textOrNull,
});

const mcpReport = z.object({
  status: z.enum(["failed", "cancelled"]),
  error: textOrNull,
  signInRequired: flag,
});

/** Something the provider warned about: an MCP server it could not start, or its own message. */
export const paneWarning = z.discriminatedUnion("source", [
  z.object({ source: z.literal("mcpServer"), server: text, reports: z.array(mcpReport) }),
  z.object({
    source: z.enum(["startup", "warning", "deprecation"]),
    details: z.array(z.object({ message: text, text: AgentTextSchema })),
  }),
]);

/** The warnings this Pane can read; a kind from a newer Host is left out. */
const readableWarnings = z.array(z.unknown()).transform((values) =>
  values.flatMap((value): z.output<typeof paneWarning>[] => {
    const read = paneWarning.safeParse(value);
    return read.success ? [read.data] : [];
  }),
);

export const AgentStatusSchema = z.enum(["initializing", "idle", "running", "error", "closed"]);

/** A Pane's agent as the Host last saw it. */
export const AgentReportSchema = z.object({
  id: text,
  ...fromProvider,
  cwd: text,
  workspaceId: maybeText,
  title: textOrNull,
  status: AgentStatusSchema,
  createdAt: text,
  updatedAt: text,
  lastUserMessageAt: textOrNull,
  archivedAt: absentText,
  persistence: paneIdentity.nullable(),
  runtimeInfo: paneRuntime.optional(),
  lastError: maybeText,
  capabilities: paneCapabilities,
  currentModeId: textOrNull,
  availableModes: z.array(paneMode),
  model: textOrNull,
  thinkingOptionId: absentText,
  effectiveThinkingOptionId: absentText,
  options: fields.optional(),
  controls: z.array(AgentOptionControlSchema).optional(),
  pendingPermissions: z.array(AgentPermissionRequestPayloadSchema),
  activeTurn: runningTurn.nullish(),
  usageScopeKey: maybeText,
  lastUsage: paneUsage.optional(),
  usageWarning: paneUsageWarning.nullish(),
  warnings: readableWarnings.optional(),
  labels: stringMap.default({}),
  metadata: z.record(text, z.unknown() as z.ZodType<JsonValue>).optional(),
  requiresAttention: maybeFlag,
  attentionReason: attentionReason.nullish(),
  attentionTimestamp: absentText,
  backgroundWork: z.object({ count: count }).optional(),
  providerUnavailable: maybeFlag,
  internal: maybeFlag,
  background: maybeFlag,
});
export type AgentReport = z.output<typeof AgentReportSchema>;
