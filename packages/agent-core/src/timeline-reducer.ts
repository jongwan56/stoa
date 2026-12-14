/**
 * What one event of a Host's timeline does to a list of rows. Text and reasoning grow the row they
 * continue; a call's updates land on its one row; a task list records each change as its own row;
 * reasoning stays open (`loading`) until any other event arrives. A row the event leaves alone
 * keeps its identity, and so does the list when the event changes nothing.
 */
import type {
  AgentProvider,
  AgentTimelineItem,
  UnsupportedTimelineItem,
} from "@stoa/agent-protocol/agent-types";
import type { AgentStreamEvent } from "@stoa/agent-protocol/pane-wire";
import { unknownTimelineItemAsUnsupported } from "@stoa/agent-protocol/unsupported-items";
import { agentText } from "./agent-text";
import { type TaskStatus, taskListFromToolCall } from "./tool-result";
import {
  callChanged,
  mergeCall,
  streamTimelineItemIdentity,
  toolIdentity,
} from "./transcript-tools";
import {
  type AssistantMessageItem,
  isAgentToolCallItem,
  type StreamItem,
  type StreamUpdateSource,
  type TaskActivity,
  type TimelinePosition,
  type TodoEntry,
} from "./transcript-types";
import {
  createUserMessage,
  findUserMessage,
  mergeUserMessage,
  setPromptTurn,
} from "./transcript-users";

/** How an event arrived and its Host position, and ids a new answer must not take. */
type Options = { source?: StreamUpdateSource; timelineCursor?: TimelinePosition } & {
  reservedItemIds?: ReadonlySet<string>;
};

/**
 * An id for a row the Host gave none: from what the row shows, its time and how many rows came
 * before it, so replaying the same history names its rows the same.
 */
export function createUniqueTimelineId(
  count: number,
  kind: string,
  seed: string,
  timestamp: Date | null,
): string {
  let hash = 0;
  for (const unit of seed.split("")) hash = (Math.imul(hash, 31) + unit.charCodeAt(0)) | 0;
  const stamp = timestamp ? timestamp.getTime() : 0;
  return [kind, stamp, Math.abs(hash).toString(36), count.toString(36)].join("_");
}

/** When and where an event happened, as a row records it. */
interface Moment {
  timestamp: Date | null;
  turnId?: string;
  position?: TimelinePosition;
}

/** The parts of `at` a row takes: its time always, its turn and Host position when known. */
function stamp({ timestamp, turnId, position }: Moment) {
  return {
    timestamp,
    ...(turnId ? { turnId } : {}),
    ...(position ? { timelineCursor: position } : {}),
  };
}

/**
 * Rows being changed by events. The list is copied on its first change; the open reasoning, the
 * first row of each call and the ids in use are looked up once and kept as rows change.
 */
class Draft {
  #own: boolean;
  #open: Set<number> | undefined;
  #calls: Map<string, number> | undefined;
  #ids: Set<string> | undefined;

  constructor(
    public rows: StreamItem[],
    own = false,
  ) {
    this.#own = own;
  }

  get size() {
    return this.rows.length;
  }

  at(index: number): StreamItem | undefined {
    return this.rows[index];
  }

  write(index: number, row: StreamItem) {
    if (!this.#own) {
      this.rows = this.rows.slice();
      this.#own = true;
    }
    this.rows[index] = row;
    if (row.kind === "thought" && row.status === "loading") this.#open?.add(index);
    else this.#open?.delete(index);
    const call = streamTimelineItemIdentity(row);
    if (call !== null && this.#calls && !this.#calls.has(call)) this.#calls.set(call, index);
    this.#ids?.add(row.id);
  }

  append(row: StreamItem) {
    this.write(this.size, row);
  }

  /** Takes `rows` as they are, when a change made a new list of the same rows. */
  adopt(rows: StreamItem[]) {
    if (rows === this.rows) return;
    this.rows = rows;
    this.#own = true;
  }

  closeReasoning() {
    this.#open ??= new Set(this.rows.flatMap((row, index) => (isOpenThought(row) ? [index] : [])));
    for (const index of [...this.#open]) {
      const row = this.rows[index];
      if (row?.kind === "thought") this.write(index, { ...row, status: "ready" });
    }
  }

  callIndex(identity: string): number | undefined {
    if (!this.#calls) {
      this.#calls = new Map();
      for (const [index, row] of this.rows.entries()) {
        const call = streamTimelineItemIdentity(row);
        if (call !== null && !this.#calls.has(call)) this.#calls.set(call, index);
      }
    }
    return this.#calls.get(identity);
  }

  hasId(id: string) {
    this.#ids ??= new Set(this.rows.map((row) => row.id));
    return this.#ids.has(id);
  }

  newId(kind: string, seed: string, timestamp: Date | null) {
    return createUniqueTimelineId(this.size, kind, seed, timestamp);
  }
}

const isOpenThought = (row: StreamItem) => row.kind === "thought" && row.status === "loading";

/** `rows` with every open reasoning closed. */
export function finalizeActiveThoughts(rows: StreamItem[]): StreamItem[] {
  const draft = new Draft(rows);
  draft.closeReasoning();
  return draft.rows;
}

type Item<T extends AgentTimelineItem["type"]> = Extract<AgentTimelineItem, { type: T }>;
const withoutReturns = (text: string) => text.replaceAll("\r", "");

function addPrompt(draft: Draft, item: Item<"user_message">, at: Moment) {
  const text = withoutReturns(item.text);
  const clientId = item.clientMessageId;
  if (text.trim() || item.images?.length) {
    const prompt = createUserMessage({
      id: item.messageId ?? draft.newId("user", text.trim(), at.timestamp),
      ...stamp(at),
      messageId: item.messageId,
      clientMessageId: clientId,
      sender: item.sender,
      text,
      nativeImages: item.images,
    });
    const index = findUserMessage(draft.rows, prompt);
    const existing = draft.at(index);
    if (existing?.kind !== "user_message") draft.append(prompt);
    else {
      const joined = mergeUserMessage(existing, prompt, "existing");
      // A copy found by the Host's id belongs to the turn it came in.
      if (joined !== existing)
        draft.write(index, at.turnId && !clientId ? { ...joined, turnId: at.turnId } : joined);
    }
  }
  if (clientId) draft.adopt(setPromptTurn(draft.rows, clientId, at.turnId));
}

/** The id of a new answer: the Host's, or a segment of it when an earlier row has that id. */
function answerId(
  draft: Draft,
  messageId: string | undefined,
  text: string,
  at: Moment,
  options: Options,
) {
  if (!messageId) return draft.newId("assistant", text.trim(), at.timestamp);
  const taken = (id: string) => options.reservedItemIds?.has(id) || draft.hasId(id);
  if (!taken(messageId)) return messageId;
  const segment = `${messageId}:segment:${(at.timestamp?.getTime() ?? 0).toString(36)}`;
  let id = segment;
  for (let n = 1; taken(id); n++) id = `${segment}:${n.toString(36)}`;
  return id;
}

function addAnswer(draft: Draft, item: Item<"assistant_message">, at: Moment, options: Options) {
  const text = withoutReturns(item.text);
  if (!text) return;
  const continues = (row: StreamItem | undefined): row is AssistantMessageItem =>
    row?.kind === "assistant_message" &&
    (row.turnId === undefined || at.turnId === undefined || row.turnId === at.turnId) &&
    (item.messageId === undefined || item.messageId === row.messageId);
  const last = draft.size - 1;
  // A live answer goes on past a prompt the user sent while it streamed.
  const target = continues(draft.at(last))
    ? last
    : options.source !== "canonical" &&
        draft.at(last)?.kind === "user_message" &&
        continues(draft.at(last - 1))
      ? last - 1
      : -1;
  const row = draft.at(target);
  if (row?.kind === "assistant_message") {
    draft.write(target, { ...row, ...stamp(at), text: row.text + text });
    return;
  }
  if (!text.trim()) return;
  draft.append({
    kind: "assistant_message",
    id: answerId(draft, item.messageId, text, at, options),
    ...(item.messageId ? { messageId: item.messageId } : {}),
    ...stamp(at),
    text,
  });
}

function addReasoning(draft: Draft, item: Item<"reasoning">, at: Moment) {
  const text = withoutReturns(item.text);
  if (!text) return;
  const last = draft.at(draft.size - 1);
  if (last?.kind === "thought" && last.turnId === at.turnId) {
    draft.write(draft.size - 1, {
      ...last,
      ...stamp(at),
      text: last.text + text,
      status: "loading",
    });
  } else if (text.trim()) {
    draft.append({
      kind: "thought",
      id: draft.newId("thought", text.trim(), at.timestamp),
      ...stamp(at),
      text,
      status: "loading",
    });
  }
}

function stateOf(task: TodoEntry): TaskStatus {
  return task.completed ? "completed" : (task.status ?? "pending");
}

/** What changed from `before` to `after`: tasks are known by id, else by place and text. */
function taskChanges(before: readonly TodoEntry[], after: readonly TodoEntry[]): TaskActivity[] {
  if (before.length === 0) return after.length ? [{ type: "created", count: after.length }] : [];
  const keyOf = (task: TodoEntry, index: number) => task.id ?? `${index}:${task.text}`;
  const was = new Map(before.map((task, index) => [keyOf(task, index), stateOf(task)]));
  return after.flatMap((task, index): TaskActivity[] => {
    const previous = was.get(keyOf(task, index));
    const now = stateOf(task);
    if (previous === undefined) return [{ type: "added", task: task.text }];
    if (previous === now || now === "pending") return [];
    return [{ type: now === "completed" ? "completed" : "started", task: task.text }];
  });
}

function addTaskList(
  draft: Draft,
  provider: AgentProvider,
  input: readonly TodoEntry[],
  at: Moment,
) {
  const items = input.map(({ text, completed, id, status, activeForm }) =>
    Object.assign(
      { text, completed },
      id ? { id } : {},
      status ? { status } : {},
      activeForm ? { activeForm } : {},
    ),
  );
  const index = draft.rows.findLastIndex(
    (row) => row.kind === "todo_list" && row.provider === provider,
  );
  const known = draft.at(index);
  const changes = taskChanges(known?.kind === "todo_list" ? known.items : [], items);
  if (changes.length === 0) {
    if (known?.kind === "todo_list") draft.write(index, { ...known, ...stamp(at), items });
    return;
  }
  const last = draft.at(draft.size - 1);
  const [change] = changes;
  // Tasks added right after a list was made, all still waiting, are part of making it.
  if (
    changes.length === 1 &&
    change?.type === "added" &&
    last?.kind === "todo_list" &&
    last.provider === provider &&
    last.activity.type === "created" &&
    items.every((task) => stateOf(task) === "pending")
  ) {
    draft.write(draft.size - 1, {
      ...last,
      ...stamp(at),
      items,
      activity: { type: "created", count: items.length },
    });
    return;
  }
  for (const activity of changes) {
    const seed = [provider, JSON.stringify(activity), JSON.stringify(items)].join(":");
    draft.append({
      kind: "todo_list",
      id: draft.newId("todo", seed, at.timestamp),
      ...stamp(at),
      provider,
      items,
      activity,
    });
  }
}

/** Claude's own task bookkeeping, which its CLI shows as a task list rather than as calls. */
function isClaudeTaskTool(provider: AgentProvider, name: string) {
  const plain = name
    .trim()
    .toLowerCase()
    .replace(/[.\s-]+/g, "_");
  return (
    provider === "claude" &&
    ["taskcreate", "taskupdate", "tasklist", "todowrite", "todo_write"].includes(plain)
  );
}

function addCall(draft: Draft, provider: AgentProvider, item: Item<"tool_call">, at: Moment) {
  const tasks = taskListFromToolCall(
    item.name,
    item.detail.type === "unknown" ? item.detail.input : null,
  );
  if (tasks) {
    addTaskList(draft, provider, tasks, at);
    return;
  }
  if (isClaudeTaskTool(provider, item.name)) return;
  const { callId, name, status, error, detail, metadata, agentMessage } = item;
  const update = {
    provider,
    callId,
    name,
    status,
    error,
    detail,
    metadata,
    ...(agentMessage ? { agentMessage } : {}),
  };
  const identity = toolIdentity(callId, at.turnId);
  const index = draft.callIndex(identity);
  const row = index === undefined ? undefined : draft.at(index);
  if (index === undefined || !row || !isAgentToolCallItem(row)) {
    draft.append({
      kind: "tool_call",
      id: `agent_tool_${identity}`,
      ...stamp(at),
      payload: { source: "agent", data: { ...update, error: status === "failed" ? error : null } },
    });
    return;
  }
  const merged = mergeCall(row, update, at.timestamp, at.position);
  if (callChanged(row, merged))
    draft.write(index, at.turnId ? { ...merged, turnId: at.turnId } : merged);
}

function addCompaction(draft: Draft, item: Item<"compaction">, at: Moment) {
  const index =
    item.status === "completed"
      ? draft.rows.findIndex((row) => row.kind === "compaction" && row.status === "loading")
      : -1;
  const running = draft.at(index);
  if (running?.kind === "compaction") {
    const { timestamp: _, ...placed } = stamp(at);
    draft.write(index, {
      ...running,
      ...placed,
      status: "completed",
      trigger: item.trigger ?? running.trigger,
      preTokens: item.preTokens ?? running.preTokens,
    });
    return;
  }
  draft.append({
    kind: "compaction",
    id: draft.newId("compaction", item.status, at.timestamp),
    ...stamp(at),
    status: item.status,
    trigger: item.trigger,
    preTokens: item.preTokens,
  });
}

function addUnsupported(draft: Draft, item: UnsupportedTimelineItem, at: Moment) {
  draft.append({
    kind: "unsupported",
    id: draft.newId("unsupported", `${item.kind}\n${item.raw}`, at.timestamp),
    ...stamp(at),
    ...(item.provider ? { provider: item.provider } : {}),
    itemKind: item.kind,
    raw: item.raw,
    ...(item.truncated ? { truncated: true } : {}),
  });
}

function addNotice(draft: Draft, item: Item<"notification" | "error">, at: Moment) {
  const failure = item.type === "error";
  draft.append({
    kind: "notification",
    sourceType: item.type,
    id: draft.newId(item.type, item.message ?? "", at.timestamp),
    ...stamp(at),
    level: failure ? "error" : item.level,
    message: agentText(item.messageText, item.message ?? "Unknown error"),
    ...(!failure && item.markdown ? { markdown: true } : {}),
  });
}

/** Applies `event` to `draft`. Every event but streamed reasoning and plugin data closes reasoning. */
function apply(draft: Draft, event: AgentStreamEvent, timestamp: Date | null, options: Options) {
  if (event.type !== "timeline") {
    draft.closeReasoning();
    return;
  }
  const { item, provider } = event;
  const at: Moment = { timestamp, turnId: event.turnId, position: options.timelineCursor };
  if (item.type === "plugin") return;
  if (item.type === "reasoning") {
    addReasoning(draft, item, at);
    return;
  }
  if (item.type === "user_message") addPrompt(draft, item, at);
  else if (item.type === "assistant_message") addAnswer(draft, item, at, options);
  else if (item.type === "tool_call") addCall(draft, provider, item, at);
  else if (item.type === "todo") addTaskList(draft, provider, item.items ?? [], at);
  else if (item.type === "turn_outcome")
    draft.append({
      kind: item.type,
      id: draft.newId(item.type, item.outcome, timestamp),
      ...stamp(at),
      outcome: item.outcome,
    });
  else if (item.type === "compaction") addCompaction(draft, item, at);
  else if (item.type === "unsupported") addUnsupported(draft, item, at);
  else if (item.type === "notification" || item.type === "error") addNotice(draft, item, at);
  else addUnsupported(draft, unknownTimelineItemAsUnsupported(item) as UnsupportedTimelineItem, at);
  draft.closeReasoning();
}

/** `rows` after one event; `rows` itself when the event changes nothing. */
export function reduceStreamUpdate(
  rows: StreamItem[],
  event: AgentStreamEvent,
  timestamp: Date | null,
  options: Options = {},
): StreamItem[] {
  const draft = new Draft(rows);
  apply(draft, event, timestamp, options);
  return draft.rows;
}

/** The rows of a page of history, its reasoning closed. */
export function hydrateStreamState(
  history: { event: AgentStreamEvent; timestamp: Date | null; timelineCursor?: TimelinePosition }[],
  options: Pick<Options, "source" | "reservedItemIds"> = {},
): StreamItem[] {
  const draft = new Draft([], true);
  for (const { event, timestamp, timelineCursor } of history)
    apply(draft, event, timestamp, { ...options, timelineCursor });
  draft.closeReasoning();
  return draft.rows;
}
