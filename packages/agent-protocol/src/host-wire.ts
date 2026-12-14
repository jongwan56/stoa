import type {
  AgentMode,
  AgentProvider,
  AgentRuntimeInfo,
  AgentTimelineItem,
  AgentTurnRetry,
  AgentTurnStatus,
  AgentUsage,
  AgentUsageWarning,
  AgentWarning,
} from "./agent-types.js";
import type {
  AgentReport,
  AgentStreamEvent,
  HostMessage,
  ProviderSubagentDescriptorPayload,
} from "./pane-wire.js";

// What the Agent Host (`apps/daemon/src/agent_host`) sends about a live Pane besides the Pane
// protocol's own messages: the state it replays to a Pane that attaches, and each change after it.

/** A recorded row of a Pane's timeline, numbered by `seq` within its epoch. */
export interface AgentTimelineRow {
  seq: number;
  timestamp: string | null;
  item: AgentTimelineItem;
  readonly turnId?: string;
  readonly providerMessageId?: string;
}

type SeqSpan = { startSeq: number; endSeq: number };

/**
 * A row as the Host keeps it: the recorded rows it merged into one (`collapsed` names how), with
 * `seq` the newest of them.
 */
export type ProjectedTimelineRow = AgentTimelineRow & {
  turnId?: string;
  providerMessageId?: string;
  seqStart: number;
  seqEnd: number;
  sourceSeqRanges: SeqSpan[];
  collapsed: Array<"assistant_merge" | "reasoning_merge" | "tool_lifecycle" | "identity">;
};

type TimelineReply = Extract<HostMessage, { type: "fetch_agent_timeline_response" }>;

/** A page of a Pane's timeline, placed in the Host's rows as the Pane protocol's timeline reply is. */
export type AgentTimelineFetchResult = Pick<
  TimelineReply["payload"],
  "epoch" | "direction" | "reset" | "staleCursor" | "gap" | "window" | "hasOlder" | "hasNewer"
> & {
  startSeq: number | null;
  endSeq: number | null;
  rows: ProjectedTimelineRow[];
};

type AttentionReason = "finished" | "response" | "error" | "permission";

/** An agent's call for the user, with the notification the Host would show for it. */
interface HostAttention {
  reason: AttentionReason;
  turnId: string | null;
  timestamp: string;
  notification: {
    title: string;
    body: string;
    data: Record<string, unknown> & {
      serverId: string;
      workspaceId?: string;
      agentId: string;
      reason: AttentionReason;
    };
  };
  preview: boolean;
  permissionRequestId: string | null;
}

type SubagentAddress = { parentAgentId: string; subagentId: string };

type HostSubagentUpdate =
  | { type: "upsert"; subagent: ProviderSubagentDescriptorPayload }
  | ({ type: "remove" } & SubagentAddress)
  | ({
      type: "timeline";
      provider: AgentProvider;
      epoch: string;
      row: AgentTimelineRow;
    } & SubagentAddress);

type FromProvider<Shape> = Shape & { provider: AgentProvider };

/** Work the provider still runs for this session, as reported by the Agent Host. */
export interface HostBackgroundTask {
  id: string;
  kind: string;
  description: string;
}

/** What changed in a Pane's session, beyond the Pane protocol's stream events. */
type HostChange =
  | AgentStreamEvent
  | FromProvider<{ type: "usage_updated"; usage: AgentUsage; turnId?: string }>
  | FromProvider<{
      type: "mode_changed";
      currentModeId: string | null;
      availableModes: AgentMode[];
    }>
  | FromProvider<{ type: "model_changed"; runtimeInfo: AgentRuntimeInfo }>
  | FromProvider<{ type: "thinking_option_changed"; thinkingOptionId: string | null }>
  | FromProvider<{ type: "options_changed"; patch: Record<string, unknown> }>
  | FromProvider<{ type: "turn_retry"; retry: AgentTurnRetry | null; turnId?: string }>
  | FromProvider<{ type: "turn_status"; status: AgentTurnStatus | null; turnId?: string }>
  | FromProvider<{ type: "usage_warning"; warning: AgentUsageWarning | null }>
  | FromProvider<{ type: "warnings"; warnings: AgentWarning[] }>
  | FromProvider<{ type: "provider_subagent"; event: unknown }>
  | FromProvider<{ type: "background_work"; items: unknown[] | null }>
  | { type: "state"; lifecycle: string }
  | {
      type: "timeline_replacement";
      timeline: AgentTimelineFetchResult;
      subagents?: ProviderSubagentDescriptorPayload[];
    };

/** One change to a live Pane, with the agent's state after it. */
export interface HostEvent {
  paneId: string;
  sequence: number;
  epoch: string;
  sessionId?: string | null;
  event: HostChange;
  agent: AgentReport;
  lifecycle: string;
  activeTurns: string[];
  backgroundTasks?: HostBackgroundTask[];
  protocol?: HostMessage;
  stream?: AgentStreamEvent | null;
  row?: unknown;
  subagent?: HostSubagentUpdate;
  attention?: HostAttention;
  completionText?: string;
  runtime?: AgentRuntimeInfo;
  usage?: AgentUsage;
  availableModes?: AgentMode[];
  /** Updated Pane features when a reconnected runtime changes capabilities. */
  workspaceFeatures?: HostWorkspaceFeatures;
  /** The provider's ID for a prompt the Pane sent with its own. */
  messageIdentity?: { clientMessageId: string; providerMessageId: string };
}

/** The Pane features this Host's sessions support; an older Host leaves the newer ones out. */
type HostWorkspaceFeatures = Record<
  "fsEntryOps" | "fsEntryDuplicate" | "workspaceFileEditing",
  boolean
> &
  Partial<
    Record<
      | "agentAttention"
      | "providerSubagents"
      | "providerSubagentNesting"
      | "projectedSubagentTimeline"
      | "nativeSessionFork"
      | "nativeSessionForkTailOnly"
      | "taskStop",
      boolean
    >
  >;

/** A live Pane's state as the Host replays it to a Pane that attaches. */
export interface HostSnapshot {
  agent: AgentReport;
  sequence: number;
  timeline: AgentTimelineFetchResult;
  subagents: ProviderSubagentDescriptorPayload[];
  backgroundTasks?: HostBackgroundTask[];
  workspaceFeatures?: HostWorkspaceFeatures;
  readOnly?: boolean;
  events?: HostEvent[];
}

/** The Host's answer to a Pane protocol request, with the state it left when it changed any. */
export interface HostProtocolReply {
  messages: HostMessage[];
  snapshot?: HostSnapshot | null;
}

/** A setting the provider's own configuration can keep. */
export type NativeSetting = "model" | "mode" | "thinking" | `option:${string}`;

/** Settings to keep in the provider's own configuration; what is left out stays as it is. */
export interface NativeSettingsChoices {
  model?: string | null;
  modeId?: string | null;
  thinkingOptionId?: string | null;
  /** The model the thinking level is for, as Claude Code keeps one per model. */
  thinkingModel?: string | null;
  options?: Record<string, unknown>;
}

/** Which settings were kept, which a higher-priority setting overrides, and which last only this session. */
export interface NativeSettingsOutcome {
  saved: NativeSetting[];
  overridden: Array<{ setting: NativeSetting; by: string; path?: string; variable?: string }>;
  sessionOnly: Array<{ setting: NativeSetting; reason: "no-mechanism" | "value-not-persistable" }>;
}
