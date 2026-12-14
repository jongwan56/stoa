import {
  applyStreamEvent,
  finalizeActiveThoughts,
  hydrateStreamState,
  reduceStreamUpdate,
  replaceWithCanonicalStream,
  type StreamItem,
  streamTimelineItemIdentity,
} from "@stoa/agent-core/transcript";
import type { HostMessage } from "@stoa/agent-protocol/pane-wire";

type ChildPage = Extract<
  HostMessage,
  { type: "agent.provider_subagents.timeline.get.response" }
>["payload"];

type ChildEvent = Extract<
  Extract<HostMessage, { type: "agent.provider_subagents.update" }>["payload"],
  { kind: "timeline" }
>;

interface Cursor {
  epoch: string;
  startSeq: number;
  endSeq: number;
}

export interface ChildHistory {
  tail: StreamItem[];
  head: StreamItem[];
  epoch: string | null;
  lastSeq: number;
  hasOlder: boolean;
  cursor: Cursor | undefined;
  needsRefresh: boolean;
}

export const emptyChildHistory: ChildHistory = {
  tail: [],
  head: [],
  epoch: null,
  lastSeq: 0,
  hasOlder: false,
  cursor: undefined,
  needsRefresh: false,
};

function parseTimestamp(value: string | null | undefined): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function receiveChildEvent(current: ChildHistory, packet: ChildEvent): ChildHistory {
  const { epoch, seq, provider, item } = packet;
  if ((current.epoch !== null && current.epoch !== epoch) || seq <= current.lastSeq) return current;
  const cursor = current.cursor;
  if (cursor && seq > cursor.endSeq + 1) {
    return { ...current, lastSeq: seq, needsRefresh: true };
  }
  const event = { type: "timeline" as const, provider, item };
  const timestamp = parseTimestamp(packet.timestamp);
  const timelineCursor = { epoch, seq };
  if (!cursor) {
    const head = reduceStreamUpdate(current.head, event, timestamp, {
      source: "live",
      timelineCursor,
    });
    return { ...current, epoch, lastSeq: seq, head };
  }
  const updates = applyStreamEvent({
    tail: current.tail,
    head: current.head,
    event,
    timestamp,
    timelineCursor,
  });
  return {
    ...current,
    tail: updates.tail,
    head: updates.head,
    lastSeq: seq,
    cursor: { ...cursor, endSeq: seq },
  };
}

export function rowSeq(item: StreamItem): number | undefined {
  return "timelineCursor" in item ? item.timelineCursor?.seq : undefined;
}

type SourceRowSpan = {
  seq: number;
  seqStart?: number;
  seqEnd?: number;
  sourceSeqRanges?: { startSeq: number; endSeq: number }[];
};

/** Whether any hydrated row in a Host page already covers source sequence `seq`. */
function pageCoversSeq(rows: readonly SourceRowSpan[], seq: number): boolean {
  return rows.some((row) =>
    row.sourceSeqRanges?.length
      ? row.sourceSeqRanges.some((range) => seq >= range.startSeq && seq <= range.endSeq)
      : seq >= (row.seqStart ?? row.seq) && seq <= (row.seqEnd ?? row.seq),
  );
}

/**
 * Live head rows that precede an incoming page and are not already folded into it: they settle
 * ahead of the page instead of being dropped when `canonical` covers past them.
 */
export function uncoveredHeadBefore(
  head: readonly StreamItem[],
  startSeq: number,
  rows: readonly SourceRowSpan[],
): StreamItem[] {
  const preceding = head.filter((item) => {
    const seq = rowSeq(item);
    return seq !== undefined && seq < startSeq && !pageCoversSeq(rows, seq);
  });
  return preceding.length ? finalizeActiveThoughts(preceding) : [];
}

/**
 * The last sequence actually represented in a merged `canonical` tail (`incoming` plus any
 * retained `suffix` from the previous tail). Live `head` rows past this seq stay in `head`.
 */
export function canonicalEndSeq(
  pageEndSeq: number | null,
  suffix: readonly StreamItem[],
): number | null {
  if (pageEndSeq === null) return null;
  let end = pageEndSeq;
  for (const item of suffix) {
    const seq = rowSeq(item);
    if (seq !== undefined && seq > end) end = seq;
  }
  return end;
}

/** Concatenate adjacent text and replace updates to a tool in the position where it started. */
export function joinPage(before: StreamItem[], after: StreamItem[]): StreamItem[] {
  const joined = [...before];
  const identities = new Map<string, number>();
  for (const [index, item] of joined.entries()) {
    const key = streamTimelineItemIdentity(item);
    if (key !== null) identities.set(key, index);
  }
  for (const item of after) {
    const key = streamTimelineItemIdentity(item);
    const priorIndex = key === null ? undefined : identities.get(key);
    if (priorIndex !== undefined) {
      joined[priorIndex] = item;
      continue;
    }
    const last = joined.at(-1);
    if (
      last?.kind === "assistant_message" &&
      item.kind === "assistant_message" &&
      last.messageId === item.messageId &&
      last.turnId === item.turnId
    ) {
      joined[joined.length - 1] = {
        ...last,
        text: last.text + item.text,
        timelineCursor: item.timelineCursor,
      };
      continue;
    }
    if (key !== null) identities.set(key, joined.length);
    joined.push(item);
  }
  return joined;
}

export function receiveChildPage(current: ChildHistory, page: ChildPage): ChildHistory {
  const { provider, epoch, rows } = page;
  if (!provider || page.error) return current;
  const ordered = [...rows].sort((a, b) => (a.seqStart ?? a.seq) - (b.seqStart ?? b.seq));
  const first =
    page.startCursor?.seq ?? (ordered[0] ? (ordered[0].seqStart ?? ordered[0].seq) : null);
  const last =
    page.endCursor?.seq ??
    (ordered.length ? ordered.reduce((seq, row) => Math.max(seq, row.seqEnd ?? row.seq), 0) : null);
  const cursor = current.cursor;
  const sameEpoch = current.epoch === epoch && !page.reset;
  if (cursor && sameEpoch && page.direction !== "before" && last !== null && last < cursor.endSeq) {
    return current;
  }
  const hydrated = hydrateStreamState(
    ordered.map((row) => ({
      event: { type: "timeline", provider, item: row.item },
      timestamp: parseTimestamp(row.timestamp),
      timelineCursor: { epoch, seq: row.seqEnd ?? row.seq },
    })),
    { source: "canonical" },
  );
  const adjacent =
    sameEpoch &&
    cursor &&
    first !== null &&
    last !== null &&
    first <= cursor.endSeq + 1 &&
    last + 1 >= cursor.startSeq;
  const startSeq = adjacent ? Math.min(first, cursor.startSeq) : first;
  const endSeq = adjacent ? Math.max(last, cursor.endSeq) : last;
  let displayed = hydrated;
  if (adjacent && first > cursor.startSeq) {
    const tailPrefix = current.tail.filter((item) => (rowSeq(item) ?? Infinity) < first);
    const headPrefix = uncoveredHeadBefore(current.head, first, ordered);
    displayed = joinPage(
      headPrefix.length ? joinPage(tailPrefix, headPrefix) : tailPrefix,
      displayed,
    );
  }
  const suffix =
    adjacent && last < cursor.endSeq
      ? current.tail.filter((item) => (rowSeq(item) ?? 0) > last)
      : [];
  if (suffix.length) {
    displayed = joinPage(displayed, suffix);
  }
  const replacement = replaceWithCanonicalStream({
    canonical: displayed,
    previousTail: current.tail,
    previousHead: current.head,
    sendingClientMessageIds: [],
    preserveContinuity: sameEpoch && (!cursor || Boolean(adjacent)),
    canonicalCoverage: { epoch, endSeq: canonicalEndSeq(last, suffix) },
  });
  return {
    tail: replacement.tail,
    head: replacement.head,
    epoch,
    lastSeq: sameEpoch ? Math.max(current.lastSeq, endSeq ?? 0) : (endSeq ?? 0),
    hasOlder: adjacent && first > cursor.startSeq ? current.hasOlder : page.hasOlder,
    cursor: startSeq === null || endSeq === null ? undefined : { epoch, startSeq, endSeq },
    needsRefresh: sameEpoch && current.needsRefresh && current.lastSeq > (endSeq ?? 0),
  };
}
