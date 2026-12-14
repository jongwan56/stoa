/**
 * Builders for tests of the conversation: what a Host sends (`events`) and the rows the Pane draws
 * from it (`rows`). Every row and event gets a fixed time unless the test passes one, so what a test
 * builds twice compares equal. Agent core tests import this module; Web view tests reach it through
 * `apps/web/src/agent/test-kit`.
 */
import type { AgentProvider, ToolCallDetail } from "@stoa/agent-protocol/agent-types";
import type { AgentStreamEvent } from "@stoa/agent-protocol/pane-wire";
import type {
  AgentToolCallData,
  AssistantMessageItem,
  CompactionItem,
  NotificationItem,
  StreamItem,
  TaskActivity,
  ThoughtItem,
  TodoEntry,
  TodoListItem,
  ToolCallItem,
  UserMessageItem,
} from "./transcript-types";

/** The time every fixture is stamped with unless told otherwise. */
export const FIXTURE_TIME = Date.UTC(2026, 10, 20, 9);

/** `seconds` after the fixture time. */
export function fixtureTime(seconds = 0): Date {
  return new Date(FIXTURE_TIME + seconds * 1000);
}

type Timeline = Extract<AgentStreamEvent, { type: "timeline" }>;
type Item = Timeline["item"];
type ItemOf<T extends Item["type"]> = Extract<Item, { type: T }>;
type Routing = { provider?: AgentProvider; turnId?: string };

function timeline(item: Item, { provider = "codex", turnId }: Routing = {}): Timeline {
  return { type: "timeline", provider, item, ...(turnId ? { turnId } : {}) };
}

type CallFields = Partial<Omit<ItemOf<"tool_call">, "type" | "status" | "error">> & {
  status?: AgentToolCallData["status"];
  error?: unknown;
};

/** A shell call's detail, the most common thing a call carries. */
export function shellDetail(command = "git status", output?: string): ToolCallDetail {
  return { type: "shell", command, ...(output === undefined ? {} : { output }) };
}

/** What a Host sends. Each builder takes the provider and turn last. */
export const events = {
  user(text: string, fields: Partial<Omit<ItemOf<"user_message">, "type">> = {}, at?: Routing) {
    return timeline({ type: "user_message", text, ...fields }, at);
  },
  answer(text: string, messageId?: string, at?: Routing) {
    return timeline({ type: "assistant_message", text, ...(messageId ? { messageId } : {}) }, at);
  },
  reasoning(text: string, at?: Routing) {
    return timeline({ type: "reasoning", text }, at);
  },
  call({ status = "running", error, ...fields }: CallFields = {}, at?: Routing) {
    const base = {
      type: "tool_call" as const,
      callId: "call",
      name: "shell",
      detail: { type: "unknown", input: null, output: null } as ToolCallDetail,
      ...fields,
    };
    return timeline(
      status === "failed"
        ? { ...base, status, error: error ?? { message: "failed" } }
        : { ...base, status, error: null },
      at,
    );
  },
  todo(items: ItemOf<"todo">["items"], at?: Routing) {
    return timeline({ type: "todo", items }, at);
  },
  notice(
    message: string,
    fields: Partial<Omit<ItemOf<"notification">, "type">> = {},
    at?: Routing,
  ) {
    return timeline({ type: "notification", level: "info", message, ...fields }, at);
  },
  error(message: string, fields: Partial<Omit<ItemOf<"error">, "type">> = {}, at?: Routing) {
    return timeline({ type: "error", message, ...fields }, at);
  },
  compaction(
    status: "loading" | "completed",
    fields: { trigger?: "auto" | "manual"; preTokens?: number } = {},
    at?: Routing,
  ) {
    return timeline({ type: "compaction", status, ...fields }, at);
  },
  item(item: Item, at?: Routing) {
    return timeline(item, at);
  },
  started(at: Routing = {}): AgentStreamEvent {
    return {
      type: "turn_started",
      provider: at.provider ?? "codex",
      ...(at.turnId ? { turnId: at.turnId } : {}),
    };
  },
  completed(at: Routing = {}): AgentStreamEvent {
    return {
      type: "turn_completed",
      provider: at.provider ?? "codex",
      ...(at.turnId ? { turnId: at.turnId } : {}),
    };
  },
};

type RowFields<T extends StreamItem> = Partial<Omit<T, "kind" | "id">>;
type ToolFields = RowFields<ToolCallItem> & Partial<AgentToolCallData>;

/** Rows as the Pane holds them. Text rows read their id unless given text. */
export const rows = {
  user(id: string, fields: RowFields<UserMessageItem> = {}): UserMessageItem {
    return { kind: "user_message", id, text: id, timestamp: fixtureTime(), ...fields };
  },
  answer(id: string, fields: RowFields<AssistantMessageItem> = {}): AssistantMessageItem {
    return { kind: "assistant_message", id, text: id, timestamp: fixtureTime(), ...fields };
  },
  thought(id: string, fields: RowFields<ThoughtItem> = {}): ThoughtItem {
    return {
      kind: "thought",
      id,
      text: id,
      status: "ready",
      timestamp: fixtureTime(),
      ...fields,
    };
  },
  /** A call whose call id is its row id; a shell command unless given a detail or name. */
  tool(id: string, fields: ToolFields = {}): ToolCallItem {
    const { timestamp = fixtureTime(), turnId, timelineCursor, payload, ...data } = fields;
    return {
      kind: "tool_call",
      id,
      timestamp,
      ...(turnId ? { turnId } : {}),
      ...(timelineCursor ? { timelineCursor } : {}),
      payload: payload ?? {
        source: "agent",
        data: {
          provider: "codex",
          callId: id,
          name: "shell",
          status: "completed",
          error: null,
          detail: shellDetail(),
          ...data,
        },
      },
    };
  },
  todo(
    id: string,
    items: TodoEntry[],
    activity: TaskActivity,
    fields: RowFields<TodoListItem> = {},
  ): TodoListItem {
    return {
      kind: "todo_list",
      id,
      provider: "codex",
      items,
      activity,
      timestamp: fixtureTime(),
      ...fields,
    };
  },
  notice(id: string, message: string, fields: RowFields<NotificationItem> = {}): NotificationItem {
    return {
      kind: "notification",
      id,
      sourceType: "notification",
      level: "info",
      message,
      timestamp: fixtureTime(),
      ...fields,
    };
  },
  compaction(id: string, fields: RowFields<CompactionItem> = {}): CompactionItem {
    return { kind: "compaction", id, status: "completed", timestamp: fixtureTime(), ...fields };
  },
};

/** The ids of `list`, to compare a conversation's order. */
export function rowIds(list: readonly StreamItem[]): string[] {
  return list.map((row) => row.id);
}
