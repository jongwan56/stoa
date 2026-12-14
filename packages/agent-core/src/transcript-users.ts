/**
 * Prompts. A prompt the Pane sends shows at once, under the id the client gave it; the Host's copy
 * of it later joins that row by the client's id (or, without one, by the Host's id) instead of
 * adding a second one. Which wording and attachments the joined row shows is the caller's choice.
 */
import type {
  ApplyStreamEventResult,
  StreamItem,
  UserMessageInput,
  UserMessageItem,
} from "./transcript-types";

/** A new client id for a prompt the Pane is about to send. */
export function generateMessageId(): string {
  return `msg_${globalThis.crypto.randomUUID()}`;
}

/** Optional parts of a prompt, in the order a row lists them; empty ones are left out. */
const PARTS = [
  "clientMessageId",
  "messageId",
  "turnId",
  "timelineCursor",
  "images",
  "nativeImages",
  "attachments",
  "sender",
] as const satisfies readonly (keyof UserMessageInput)[];

export function createUserMessage(fields: UserMessageInput): UserMessageItem {
  const id = fields.id ?? fields.clientMessageId ?? fields.messageId;
  if (!id) throw new Error("A prompt row needs an id, a client id or a Host id");
  const row: UserMessageItem = {
    kind: "user_message",
    id,
    text: fields.text,
    timestamp: fields.timestamp,
  };
  for (const part of PARTS) {
    const value = fields[part];
    if (Array.isArray(value) ? value.length > 0 : value) Object.assign(row, { [part]: value });
  }
  return row;
}

/** A prompt the Pane sent that the Host has neither named nor placed yet. */
export function isUnreconciledLocalUserMessage(row: UserMessageItem): boolean {
  return (
    row.clientMessageId !== undefined &&
    row.messageId === undefined &&
    row.timelineCursor === undefined
  );
}

const sentAs = (row: StreamItem, clientId: string): row is UserMessageItem =>
  row.kind === "user_message" && row.clientMessageId === clientId;

/** Whether two rows are the same prompt: by the client's id when both have one, else the Host's. */
export function matchesUserMessage(row: UserMessageItem, other: UserMessageItem): boolean {
  if (row.clientMessageId && other.clientMessageId)
    return row.clientMessageId === other.clientMessageId;
  return Boolean(row.messageId) && row.messageId === other.messageId;
}

/** Which row's wording, attachments, time and turn a joined prompt keeps. */
type Presentation = "existing" | "incoming";

/**
 * One prompt from two rows of it: identities and the Host's record from whichever has them (the
 * incoming first), the rest from the row `presentation` names. `existing` itself when the join
 * changes nothing but the turn.
 */
export function mergeUserMessage(
  known: UserMessageItem,
  latest: UserMessageItem,
  presentation: Presentation,
): UserMessageItem {
  const shown = presentation === "existing" ? known : latest;
  const either = <K extends keyof UserMessageItem>(key: K) => latest[key] ?? known[key];
  const joined = createUserMessage({
    ...shown,
    clientMessageId: either("clientMessageId"),
    messageId: either("messageId"),
    timelineCursor: either("timelineCursor"),
    nativeImages: either("nativeImages"),
  });
  const keys = new Set([...Object.keys(known), ...Object.keys(joined)]);
  keys.delete("turnId");
  for (const key of keys)
    if (known[key as keyof UserMessageItem] !== joined[key as keyof UserMessageItem]) return joined;
  return known;
}

/** The index of the first row that is the same prompt as `prompt`, or -1. */
export function findUserMessage(list: readonly StreamItem[], prompt: UserMessageItem): number {
  return list.findIndex((row) => row.kind === "user_message" && matchesUserMessage(row, prompt));
}

/** A copy of `list` with `row` at `index`. */
export function replaceRow(list: readonly StreamItem[], index: number, row: StreamItem) {
  const copy = list.slice();
  copy[index] = row;
  return copy;
}

/** `list` with its prompt at `index` joined with `prompt`. */
function joinAt(list: StreamItem[], index: number, prompt: UserMessageItem, shown: Presentation) {
  const existing = list[index] as UserMessageItem;
  const message = mergeUserMessage(existing, prompt, shown);
  return { list: message === existing ? list : replaceRow(list, index, message), message };
}

const insertAt = (list: StreamItem[], index: number, row: StreamItem) => [
  ...list.slice(0, index),
  row,
  ...list.slice(index),
];

/** Joins `prompt` to its row in `list`, or inserts it at `index` (the end unless given). */
export function upsertUserMessage(
  list: StreamItem[],
  prompt: UserMessageItem,
  index = list.length,
): StreamItem[] {
  const found = findUserMessage(list, prompt);
  return found < 0 ? insertAt(list, index, prompt) : joinAt(list, found, prompt, "existing").list;
}

type Lanes = { tail: StreamItem[]; head: StreamItem[] };
type Lane = keyof Lanes;

export type UserMessageStreamUpsertInput = Lanes & {
  message: UserMessageItem;
  /** Where a prompt with no row yet goes: the end of a lane, the start of the tail, or nowhere. */
  insert: Lane | "prepend-tail" | "none";
  presentation: Presentation;
};

export type UserMessageStreamUpsertResult = ApplyStreamEventResult & {
  /** Where the prompt's row is now, and whether it was there already. */
  location: { lane: Lane; index: number; message: UserMessageItem; matched: boolean } | null;
};

/** Joins `message` to its row in the tail or the head, or places it as `insert` says. */
export function upsertUserMessageAcrossStream(
  request: UserMessageStreamUpsertInput,
): UserMessageStreamUpsertResult {
  const { tail, head, message } = request;
  const lanes: Lanes = { tail, head };
  const done = (location: UserMessageStreamUpsertResult["location"]) => ({
    ...lanes,
    changedTail: lanes.tail !== tail,
    changedHead: lanes.head !== head,
    location,
  });
  for (const lane of ["tail", "head"] as const) {
    const index = findUserMessage(lanes[lane], message);
    if (index < 0) continue;
    const joined = joinAt(lanes[lane], index, message, request.presentation);
    lanes[lane] = joined.list;
    return done({ lane, index, message: joined.message, matched: true });
  }
  if (request.insert === "none") return done(null);
  const lane = request.insert === "head" ? "head" : "tail";
  const index = request.insert === "prepend-tail" ? 0 : lanes[lane].length;
  lanes[lane] = insertAt(lanes[lane], index, message);
  return done({ lane, index, message, matched: false });
}

/**
 * A new agent's first prompt, sent from its draft, reaching the agent's conversation: it joins
 * the Host's copy and keeps the draft's wording and attachments, or ends the tail.
 */
export function handoffCreatedAgentUserMessageToStream(
  input: Lanes & { message: UserMessageItem },
): ApplyStreamEventResult {
  return upsertUserMessageAcrossStream({ ...input, insert: "tail", presentation: "incoming" });
}

/** Shows a prompt the Pane is sending: after the streaming head, or at the end of the tail. */
export function appendSubmittedUserMessage({
  tail,
  head,
  message,
}: Lanes & { message: UserMessageItem }): Lanes {
  const clientId = message.clientMessageId;
  if (!clientId) throw new Error("A sent prompt needs a client id");
  if ([...tail, ...head].some((row) => sentAs(row, clientId)))
    throw new Error(`Prompt ${clientId} was already sent`);
  return head.length > 0 ? { tail, head: [...head, message] } : { tail: [...tail, message], head };
}

/** Takes back a prompt the Host refused, unless the Host has already recorded it. */
export function removeSubmittedUserMessage({
  tail,
  head,
  clientMessageId,
}: Lanes & { clientMessageId: string }): Lanes {
  const without = (list: StreamItem[]) => {
    const kept = list.filter(
      (row) => !sentAs(row, clientMessageId) || !isUnreconciledLocalUserMessage(row),
    );
    return kept.length < list.length ? kept : list;
  };
  return { tail: without(tail), head: without(head) };
}

/**
 * Puts the prompt the Pane sent as `clientId` in the turn the Host answered it in, or in no
 * turn when the Host names none. The Pane's guess of the turn gives way to the Host's.
 */
export function setPromptTurn(list: StreamItem[], clientId: string, turnId?: string) {
  const index = list.findIndex((row) => sentAs(row, clientId));
  const row = list[index];
  if (!row || row.turnId === turnId) return list;
  const { turnId: _guess, ...rest } = row;
  return replaceRow(list, index, turnId ? { ...rest, turnId } : rest);
}
