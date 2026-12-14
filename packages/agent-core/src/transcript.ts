/**
 * A conversation in two lanes: settled rows (`tail`) and, after them, the answer or reasoning still
 * streaming (`head`). Streaming text changes only the head, so the settled rows keep their identity
 * while it grows. Anything else that arrives, a prompt's echo or the end of a turn settles the head
 * into the tail first.
 */
import type { AgentTimelineItem } from "@stoa/agent-protocol/agent-types";
import type { AgentStreamEvent } from "@stoa/agent-protocol/pane-wire";
import {
  createUniqueTimelineId,
  finalizeActiveThoughts,
  reduceStreamUpdate,
} from "./timeline-reducer";
import { mergeCall, streamTimelineItemIdentity } from "./transcript-tools";
import {
  type ApplyStreamEventResult,
  isAgentToolCallItem,
  type StreamItem,
  type StreamUpdateSource,
  type TimelinePosition,
  type UserMessageItem,
} from "./transcript-types";
import * as prompts from "./transcript-users";

export { finalizeActiveThoughts, hydrateStreamState, reduceStreamUpdate } from "./timeline-reducer";
export { streamTimelineItemIdentity } from "./transcript-tools";
export * from "./transcript-types";
export * from "./transcript-users";

type Lanes = { tail: StreamItem[]; head: StreamItem[] };

/** `tail` with the head's rows it lacks after it, their reasoning closed. */
function settle(tail: StreamItem[], head: StreamItem[]): StreamItem[] {
  if (head.length === 0) return tail;
  const settled = new Set(tail.map((row) => row.id));
  const moving = head.filter((row) => !settled.has(row.id));
  return moving.length === 0 ? tail : [...tail, ...finalizeActiveThoughts(moving)];
}

const TURN_ENDS = new Set(["turn_completed", "turn_failed", "turn_canceled"]);

type Echo = Extract<AgentStreamEvent, { type: "timeline" }> & {
  item: Extract<AgentTimelineItem, { type: "user_message" }>;
};

/**
 * The Host's copy of a prompt. It joins the row of the prompt the Pane sent, which it confirms;
 * a prompt sent elsewhere gets a row. Once the Pane has caught up with the Host (`tail`), the
 * prompt moves to the end of the settled rows, after the head; before that (`head`) it is joined
 * where it is, or waits in the head.
 */
function echoPrompt(
  lanes: Lanes,
  event: Echo,
  timestamp: Date | null,
  position: TimelinePosition | undefined,
  place: "tail" | "head",
): ApplyStreamEventResult {
  const { tail, head } = lanes;
  const { item, turnId } = event;
  const text = item.text.replaceAll("\r", "");
  const echo = prompts.createUserMessage({
    id:
      item.messageId ??
      createUniqueTimelineId(tail.length + head.length, "user", text.trim(), timestamp),
    messageId: item.messageId,
    clientMessageId: item.clientMessageId,
    turnId,
    timelineCursor: position,
    text,
    timestamp,
    sender: item.sender,
    nativeImages: item.images,
  });
  const shows = Boolean(text.trim() || item.images?.length);
  const clientId = echo.clientMessageId;
  const confirm = (list: StreamItem[]) =>
    clientId ? prompts.setPromptTurn(list, clientId, turnId) : list;
  const result = (nextTail: StreamItem[], nextHead: StreamItem[], confirmed?: string) => {
    const [confirmedTail, confirmedHead] = [confirm(nextTail), confirm(nextHead)];
    return {
      tail: confirmedTail,
      head: confirmedHead,
      changedTail: confirmedTail !== tail,
      changedHead: confirmedHead !== head,
      acknowledgedClientMessageIds: confirmed ? [confirmed] : [],
    };
  };

  if (place === "head") {
    const placed = prompts.upsertUserMessageAcrossStream({
      tail,
      head,
      message: echo,
      insert: shows ? "head" : "none",
      presentation: "existing",
    });
    const found = placed.location?.matched ? placed.location.message : undefined;
    return result(placed.tail, placed.head, found?.clientMessageId);
  }

  const settled = settle(tail, head);
  const nextHead = head.length ? [] : head;
  const index = prompts.findUserMessage(settled, echo);
  const sent = settled[index];
  if (sent?.kind !== "user_message") return result(shows ? [...settled, echo] : settled, nextHead);
  const joined = prompts.mergeUserMessage(sent, echo, "existing");
  const moved = [...settled.slice(0, index), ...settled.slice(index + 1), joined];
  return result(moved, nextHead, joined.clientMessageId);
}

/**
 * How an event arrived and its Host position. Until the Pane has caught up with the Host, an
 * echoed prompt it cannot match waits in the head (`unmatchedUserMessageInsert`).
 */
type Arrival = { source?: StreamUpdateSource; timelineCursor?: TimelinePosition } & {
  unmatchedUserMessageInsert?: "tail" | "head";
};

/** The conversation after `event`. Text and reasoning continue in the head while they stream. */
export function applyStreamEvent(
  params: Lanes & { event: AgentStreamEvent; timestamp: Date | null } & Arrival,
): ApplyStreamEventResult {
  const { tail, head, event, timestamp, source, timelineCursor } = params;
  const result = (nextTail: StreamItem[], nextHead: StreamItem[]) => ({
    tail: nextTail,
    head: nextHead,
    changedTail: nextTail !== tail,
    changedHead: nextHead !== head,
  });
  if (event.type !== "timeline") {
    if (!TURN_ENDS.has(event.type))
      return result(reduceStreamUpdate(tail, event, timestamp, { source }), head);
    return result(finalizeActiveThoughts(settle(tail, head)), head.length ? [] : head);
  }
  const { item } = event;
  if (item.type === "plugin") return result(tail, head);
  if (item.type === "user_message")
    return echoPrompt(
      { tail, head },
      { ...event, item },
      timestamp,
      timelineCursor,
      params.unmatchedUserMessageInsert ?? "tail",
    );

  const options = { source, timelineCursor };
  const answer = item.type === "assistant_message" ? item : undefined;
  const sameAnswer = (row: StreamItem | undefined) =>
    row?.kind === "assistant_message" &&
    answer !== undefined &&
    (answer.messageId === undefined || answer.messageId === row.messageId);
  const live = head.findLast((row) => row.kind === "assistant_message" || row.kind === "thought");
  const continues = item.type === "reasoning" ? live?.kind === "thought" : sameAnswer(live);
  const settling = head.length > 0 && !continues;
  const settled = settling ? settle(tail, head) : tail;
  const streaming = settling ? [] : head;
  if (!answer && item.type !== "reasoning")
    return result(reduceStreamUpdate(settled, event, timestamp, options), streaming);

  // An answer that goes on from the last settled answer takes it back into the head.
  const last = settled.at(-1);
  if (answer && streaming.length === 0 && last && sameAnswer(last))
    return result(settled.slice(0, -1), reduceStreamUpdate([last], event, timestamp, options));
  const reservedItemIds =
    answer && !streaming.some((row) => row.kind === "assistant_message")
      ? new Set(settled.map((row) => row.id))
      : undefined;
  return result(
    settled,
    reduceStreamUpdate(streaming, event, timestamp, { ...options, reservedItemIds }),
  );
}

export interface CanonicalStreamReplacementInput {
  /** The rows of the Host's page. */
  canonical: StreamItem[];
  previousTail: StreamItem[];
  previousHead: StreamItem[];
  /** Prompts on their way to the Host. */
  sendingClientMessageIds: readonly string[];
  /** Whether the page continues what the Pane drew, so rows past it are still current. */
  preserveContinuity: boolean;
  /** The timeline and last position the page covers. */
  canonicalCoverage: { epoch: string; endSeq: number | null };
}

export interface CanonicalStreamReplacementResult {
  tail: StreamItem[];
  head: StreamItem[];
  acknowledgedClientMessageIds: string[];
}

/** Rows that may be the Pane's copy of a prompt in the page; each is claimed once, earliest first. */
class Unclaimed<Row extends StreamItem> {
  #claimed = new Set<number>();
  constructor(readonly rows: readonly Row[]) {}

  claim(prompt: UserMessageItem): UserMessageItem | undefined {
    const index = this.rows.findIndex(
      (row, at) =>
        !this.#claimed.has(at) &&
        row.kind === "user_message" &&
        prompts.matchesUserMessage(row, prompt),
    );
    if (index < 0) return undefined;
    this.#claimed.add(index);
    return this.rows[index] as UserMessageItem;
  }

  rest(): Row[] {
    return this.rows.filter((_, index) => !this.#claimed.has(index));
  }
}

/**
 * A later update, from the head, to a call, task list or compaction the page already has: it
 * joins that row in `tail` instead of drawing a second one. Whether it did.
 */
function joinUpdate(tail: StreamItem[], row: StreamItem, firstCall: ReadonlyMap<string, number>) {
  const position = row.timelineCursor;
  if (!position) return false;
  if (isAgentToolCallItem(row)) {
    const index = firstCall.get(streamTimelineItemIdentity(row) ?? "");
    const call = index === undefined ? undefined : tail[index];
    if (index === undefined || !call || !isAgentToolCallItem(call)) return false;
    tail[index] = mergeCall(call, row.payload.data, row.timestamp, position);
    return true;
  }
  if (row.kind === "todo_list") {
    const list = tail.at(-1);
    if (list?.kind !== "todo_list" || list.provider !== row.provider) return false;
    tail[tail.length - 1] = {
      ...list,
      timestamp: row.timestamp,
      timelineCursor: position,
      items: row.items,
    };
    return true;
  }
  if (row.kind !== "compaction" || row.status !== "completed") return false;
  const index = tail.findIndex(
    (other) => other.kind === "compaction" && other.status === "loading",
  );
  const running = tail[index];
  if (running?.kind !== "compaction") return false;
  tail[index] = {
    ...running,
    timelineCursor: position,
    status: "completed",
    trigger: row.trigger ?? running.trigger,
    preTokens: row.preTokens ?? running.preTokens,
  };
  return true;
}

/**
 * The page's last answer and the streaming answer after it are one answer when the stream goes
 * on from it: the streaming row takes over, with the whole text.
 */
function joinStreamingAnswer(tail: StreamItem[], head: StreamItem[]) {
  const earlier = tail.at(-1);
  const live = head[0];
  if (earlier?.kind !== "assistant_message" || live?.kind !== "assistant_message") return;
  const extendsText = live.text.startsWith(earlier.text);
  const [before, after] = [earlier.timelineCursor, live.timelineCursor];
  const later = Boolean(before && after && before.epoch === after.epoch && after.seq > before.seq);
  const sameMessage =
    later && live.messageId === earlier.messageId && (live.messageId !== undefined || extendsText);
  if (!sameMessage && !extendsText) return;
  tail.pop();
  const text = !sameMessage ? earlier.text : extendsText ? live.text : earlier.text + live.text;
  head[0] = { ...live, text };
}

/**
 * Replaces the drawn conversation with a page of the Host's history, keeping what the page does
 * not cover: prompts not yet recorded, and with continuity the rows past the page. A prompt the
 * Pane sent keeps how it was sent; the client's id and the Host's id name the same prompt at
 * different moments.
 */
export function replaceWithCanonicalStream(
  page: CanonicalStreamReplacementInput,
): CanonicalStreamReplacementResult {
  const { canonical, previousHead, preserveContinuity: continuous } = page;
  const { epoch, endSeq } = page.canonicalCoverage;
  const sending = new Set(page.sendingClientMessageIds);
  const pastPage = (position: TimelinePosition | undefined) =>
    position !== undefined && position.epoch === epoch && position.seq > (endSeq ?? -Infinity);
  const isSending = (row: StreamItem) =>
    row.kind === "user_message" &&
    row.clientMessageId !== undefined &&
    sending.has(row.clientMessageId);

  const sent = new Unclaimed(
    page.previousTail.filter(
      (row): row is UserMessageItem =>
        row.kind === "user_message" && row.clientMessageId !== undefined,
    ),
  );
  const streaming = new Unclaimed(previousHead);
  const confirmed = new Set<string>();
  const tail = canonical.map((row) => {
    if (row.kind !== "user_message") return row;
    const mine = sent.claim(row) ?? streaming.claim(row);
    if (!mine) return row;
    const joined = prompts.mergeUserMessage(mine, row, "existing");
    if (joined.clientMessageId) confirmed.add(joined.clientMessageId);
    return joined;
  });

  const carried: StreamItem[] = [];
  for (const prompt of sent.rest()) {
    if (continuous ? prompts.isUnreconciledLocalUserMessage(prompt) : isSending(prompt))
      tail.push(prompt);
    else if (continuous && pastPage(prompt.timelineCursor)) carried.push(prompt);
  }

  const lastSettled = tail.at(-1);
  const settledIds = new Set<string>();
  const firstCall = new Map<string, number>();
  for (const [index, row] of tail.entries()) {
    settledIds.add(row.id);
    const call = streamTimelineItemIdentity(row);
    if (call !== null && !firstCall.has(call)) firstCall.set(call, index);
  }
  const stillLive: StreamItem[] = [];
  for (const row of [...carried, ...streaming.rest()]) {
    const current = continuous
      ? !row.timelineCursor ||
        pastPage(row.timelineCursor) ||
        (row.kind === "assistant_message" &&
          lastSettled?.kind === "assistant_message" &&
          row.text.startsWith(lastSettled.text))
      : isSending(row);
    if (!current || joinUpdate(tail, row, firstCall)) continue;
    if (row.kind === "assistant_message" || !settledIds.has(row.id)) stillLive.push(row);
  }
  joinStreamingAnswer(tail, stillLive);
  return { tail, head: stillLive, acknowledgedClientMessageIds: [...confirmed] };
}
