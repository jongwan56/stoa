import type { z } from "zod";
import type { AgentTextSchema } from "./pane-envelope.js";
import type { AgentPermissionResponseSchema, paneStartConfig } from "./pane-requests.js";
import type * as snapshot from "./pane-snapshot.js";
import type { AgentPermissionRequest, paneUsage } from "./pane-timeline.js";

// The wire's types under the names the Pane's code reads them by.

export type {
  AgentPermissionRequest,
  AgentTimelineItem,
  ToolCallDetail,
  ToolCallIconName,
  ToolCallTimelineItem,
  UnsupportedTimelineItem,
  UserMessageImage,
} from "./pane-timeline.js";

/** A provider's ID in the Host's catalog, such as `claude` or `codex`. */
export type AgentProvider = string;
export type ProviderOptions = Record<string, unknown>;
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export type AgentLifecycleStatus = z.output<typeof snapshot.AgentStatusSchema>;
export type AgentMode = z.output<typeof snapshot.paneMode>;
export type AgentModelDefinition = z.output<typeof snapshot.paneModel>;
export type AgentSelectOption = z.output<typeof snapshot.paneModelOption>;
export type ProviderSnapshotEntry = z.output<typeof snapshot.ProviderSnapshotEntrySchema>;
export type ProviderStatus = ProviderSnapshotEntry["status"];
export type AgentProviderNotice = z.output<typeof snapshot.AgentProviderNoticeSchema>;
export type AgentOptionChoice = z.output<typeof snapshot.AgentOptionChoiceSchema>;
export type AgentOptionControl = z.output<typeof snapshot.AgentOptionControlSchema>;
export type AgentOptionToggleControl = z.output<typeof snapshot.AgentOptionToggleControlSchema>;
export type AgentOptionSelectControl = z.output<typeof snapshot.AgentOptionSelectControlSchema>;
export type AgentPersistenceHandle = z.output<typeof snapshot.paneIdentity>;
export type AgentRuntimeInfo = z.output<typeof snapshot.paneRuntime>;
export type AgentTurnRetry = z.output<typeof snapshot.paneTurnRetry>;
export type AgentTurnStatus = z.output<typeof snapshot.paneTurnStatus>;
export type AgentUsageWarning = z.output<typeof snapshot.paneUsageWarning>;
export type AgentWarning = z.output<typeof snapshot.paneWarning>;
export type AgentUsage = z.output<typeof paneUsage>;

/** The flags as the Host sends them, where the rewind flags an older Host leaves out may be missing. */
type SentCapabilities = z.input<typeof snapshot.paneCapabilities>;
export type AgentCapabilityFlags = { [Flag in keyof SentCapabilities]: SentCapabilities[Flag] } & {
  [flag: string]: boolean | undefined;
};

export type AgentText = NonNullable<z.output<typeof AgentTextSchema>>;
export type AgentPermissionAction = NonNullable<AgentPermissionRequest["actions"]>[number];
export type AgentPermissionResponse = z.output<typeof AgentPermissionResponseSchema>;
/** An agent's start settings as a caller writes them. */
export type AgentSessionConfig = z.input<typeof paneStartConfig> & { internal?: boolean };

type McpWarning = Extract<AgentWarning, { source: "mcpServer" }>;
export type AgentMcpStartupReport = McpWarning["reports"][number];
