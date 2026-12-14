/**
 * The rows of a conversation. A row says what it shows (`kind`), is known by an `id` unique in its
 * conversation, and keeps the time, turn and Host timeline position of the last event that shaped
 * it. A position is missing until the Host has recorded the row.
 */
import type { KeptAttachment } from "@stoa/agent-core/attachments/types";
import type { RunSummary } from "@stoa/agent-core/tool-calls/detail-level/overview/model";
import type { AgentMessage, UserMessageSender } from "@stoa/agent-protocol/agent-message";
import type {
  AgentProvider,
  AgentTimelineItem,
  ToolCallDetail,
  UserMessageImage,
} from "@stoa/agent-protocol/agent-types";
import type { AgentAttachment } from "@stoa/agent-protocol/pane-wire";
import type { TaskStatus } from "./tool-result";

/** Where an event sits in a Host's timeline: the timeline's epoch and its sequence number. */
export type TimelinePosition = { epoch: string; seq: number };

/** The turn a row belongs to and its place in the Host's timeline, once known. */
type Placement = { turnId?: string; timelineCursor?: TimelinePosition };
type Row<Kind extends string, Fields> = {
  kind: Kind;
  id: string;
  timestamp: Date | null;
} & Placement &
  Fields;

export type UserMessageImageAttachment = KeptAttachment;
/** Who sent a prompt that the user did not type: another session or a subagent. */
export type UserMessageItemSender = UserMessageSender | AgentMessage["sender"];

/**
 * A prompt. One the Pane sent carries the client's id from the start and gains the Host's
 * (`messageId`) and position when the Host echoes it; one sent elsewhere has only the Host's.
 * Images and attachments are how the Pane sent them; `nativeImages` are what the Host recorded.
 */
export type UserMessageItem = Row<"user_message", { text: string } & PromptIds & PromptMedia>;
type PromptIds = { messageId?: string; clientMessageId?: string; sender?: UserMessageItemSender };
type PromptMedia = { images?: UserMessageImageAttachment[]; nativeImages?: UserMessageImage[] } & {
  attachments?: AgentAttachment[];
};

/** What makes a prompt row. Its id defaults to the client's id, then the Host's. */
export type UserMessageInput = Omit<UserMessageItem, "kind" | "id"> & { id?: string };

export type AssistantMessageItem = Row<"assistant_message", { text: string; messageId?: string }>;

export type TurnOutcomeItem = Row<
  "turn_outcome",
  Pick<Extract<AgentTimelineItem, { type: "turn_outcome" }>, "outcome">
>;

/** Reasoning; `loading` while it may still grow. */
export type ThoughtItem = Row<"thought", { text: string; status: "loading" | "ready" }>;
export type ThoughtStatus = ThoughtItem["status"];

/** A call as the agent reported it. `error` is set only while the call has failed. */
export type AgentToolCallData = { provider: AgentProvider; callId: string; name: string } & {
  status: "running" | "completed" | "failed" | "canceled";
  error: unknown;
  detail: ToolCallDetail;
} & { metadata?: Record<string, unknown>; agentMessage?: AgentMessage };
export type AgentToolCallStatus = AgentToolCallData["status"];
export type ToolCallPayload = { source: "agent"; data: AgentToolCallData };
export type ToolCallItem = Row<"tool_call", { payload: ToolCallPayload }>;

export type NotificationItem = Row<
  "notification",
  { sourceType: "error" | "notification"; message: string; markdown?: boolean }
> & { level: "info" | "warning" | "error" };

export type CompactionItem = Row<
  "compaction",
  { status: "loading" | "completed"; trigger?: "auto" | "manual"; preTokens?: number }
>;

/** Something the agent sent that the Pane cannot draw, as a capped raw copy. */
export type UnsupportedItem = Row<
  "unsupported",
  { itemKind: string; raw: string; provider?: string; truncated?: boolean }
>;

/** The line a finished turn folds its work into, placed after the row that started the turn. */
export type TurnSummaryItem = Row<
  "turn_summary",
  { hostId: string; expanded: boolean; tools: RunSummary }
>;

export type TodoEntry = { text: string; completed: boolean; id?: string } & {
  status?: TaskStatus;
  activeForm?: string;
};
/** What changed in a task list: one row per change. */
export type TaskActivity = { type: "created"; count: number } | { type: TaskChange; task: string };
type TaskChange = "added" | "started" | "completed";
export type TodoListItem = Row<
  "todo_list",
  { provider: AgentProvider; items: TodoEntry[]; activity: TaskActivity }
>;

export type StreamItem =
  | UserMessageItem
  | AssistantMessageItem
  | TurnOutcomeItem
  | ThoughtItem
  | ToolCallItem
  | TodoListItem
  | NotificationItem
  | CompactionItem
  | TurnSummaryItem
  | UnsupportedItem;

/** Whether an event arrives as it happens or is read back from the Host's record. */
export type StreamUpdateSource = "live" | "canonical";

/**
 * A conversation after an event: its settled rows (`tail`) and the text or reasoning still
 * streaming after them (`head`), whether each changed, and the prompts the event confirmed.
 */
export type ApplyStreamEventResult = { tail: StreamItem[]; head: StreamItem[] } & {
  changedTail: boolean;
  changedHead: boolean;
} & { acknowledgedClientMessageIds?: string[] };

/** The id other state (folding, measurements, find) keeps for a row. */
export function getStreamItemMessageId(row: StreamItem): string {
  return row.id;
}

export function isAgentToolCallItem(row: StreamItem): row is ToolCallItem {
  return row.kind === "tool_call" && row.payload.source === "agent";
}
