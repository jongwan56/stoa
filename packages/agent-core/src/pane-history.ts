import type { TimelineRange } from "@stoa/agent-core/pane-model";
import {
  hydrateStreamState,
  replaceWithCanonicalStream,
  type StreamItem,
  streamTimelineItemIdentity,
} from "@stoa/agent-core/transcript";
import type { AgentProvider } from "@stoa/agent-protocol/agent-types";
import type { AgentTimelineFetchResult } from "@stoa/agent-protocol/host-wire";
import { canonicalEndSeq, joinPage, rowSeq, uncoveredHeadBefore } from "./subagent-history";

interface OpenHistory {
  cursor: TimelineRange | undefined;
  tail: StreamItem[];
  head: StreamItem[];
  newer: boolean;
}

type LoadedRange = NonNullable<TimelineRange["retainedRanges"]>[number];

function includeRange(cursor: TimelineRange, added: LoadedRange): TimelineRange {
  const ranges = [
    ...(cursor.retainedRanges ?? []),
    { startSeq: cursor.startSeq, endSeq: cursor.endSeq },
    added,
  ];
  ranges.sort((left, right) => left.startSeq - right.startSeq);
  const merged: LoadedRange[] = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (previous && range.startSeq <= previous.endSeq + 1) {
      previous.endSeq = Math.max(range.endSeq, previous.endSeq);
    } else {
      merged.push({ ...range });
    }
  }
  const latest = merged.findIndex(
    (range) => range.startSeq <= cursor.endSeq && range.endSeq >= cursor.endSeq,
  );
  const window = merged[latest];
  if (!window) return cursor;
  const retained = merged.filter((_, index) => index !== latest);
  return {
    epoch: cursor.epoch,
    startSeq: window.startSeq,
    endSeq: window.endSeq,
    ...(retained.length ? { retainedRanges: retained } : {}),
  };
}

function selectRows(page: AgentTimelineFetchResult) {
  const { startSeq, endSeq } = page;
  return [...page.rows]
    .filter(
      (row) =>
        page.direction !== "before" ||
        startSeq === null ||
        endSeq === null ||
        ((row.seqStart ?? row.seq) >= startSeq && (row.seqStart ?? row.seq) <= endSeq),
    )
    .sort((left, right) => (left.seqStart ?? left.seq) - (right.seqStart ?? right.seq));
}

function parseTimestamp(value: string | null | undefined): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function hydrate(
  chosen: ReturnType<typeof selectRows>,
  epoch: string,
  provider: AgentProvider,
  reserved: StreamItem[],
): StreamItem[] {
  return hydrateStreamState(
    chosen.map((row) => ({
      event: {
        type: "timeline",
        provider,
        item: row.item,
        ...(row.turnId ? { turnId: row.turnId } : {}),
      },
      timestamp: parseTimestamp(row.timestamp),
      timelineCursor: { epoch, seq: row.seqEnd ?? row.seq },
    })),
    {
      source: "canonical",
      reservedItemIds: new Set(reserved.map(({ id }) => id)),
    },
  );
}

/** Apply a history page to the portion of this Pane's timeline that is currently loaded. */
export function mergePaneHistory(
  page: AgentTimelineFetchResult,
  provider: AgentProvider,
  current: OpenHistory,
  mergeWindow: boolean,
) {
  const previous = current.cursor;
  const { startSeq, endSeq, epoch, direction, window } = page;
  const sameEpoch = previous?.epoch === epoch && !page.reset;
  const hasBounds = startSeq !== null && endSeq !== null;
  let retain = sameEpoch && hasBounds;
  if (retain && previous && hasBounds) {
    if (mergeWindow) {
      retain = true;
    } else if (direction === "tail") {
      if (window.maxSeq === previous.endSeq) return;
      retain = window.maxSeq > previous.endSeq && startSeq <= previous.endSeq + 1;
    } else if (
      startSeq > previous.endSeq + 1 ||
      endSeq + 1 < (previous.retainedRanges?.[0]?.startSeq ?? previous.startSeq)
    ) {
      return;
    }
  }
  if (mergeWindow && !retain) return;
  if (direction !== "tail" && !page.reset && !hasBounds) return;

  const older =
    retain && previous && hasBounds
      ? startSeq <=
        Math.min(
          previous.startSeq,
          ...(previous.retainedRanges ?? []).map((range) => range.startSeq),
        )
        ? page.hasOlder
          ? "available"
          : "none"
        : "unchanged"
      : page.hasOlder
        ? "available"
        : "none";

  const chosen = selectRows(page);
  const tailPrefix =
    retain && hasBounds ? current.tail.filter((item) => (rowSeq(item) ?? Infinity) < startSeq) : [];
  const headPrefix = retain && hasBounds ? uncoveredHeadBefore(current.head, startSeq, chosen) : [];
  const prefix = headPrefix.length ? joinPage(tailPrefix, headPrefix) : tailPrefix;
  const suffix =
    retain && hasBounds ? current.tail.filter((item) => (rowSeq(item) ?? -1) > endSeq) : [];
  const incoming = hydrate(chosen, epoch, provider, [...prefix, ...suffix]);
  const newerTools = new Set(suffix.map(streamTimelineItemIdentity).filter((id) => id !== null));
  const canonical = joinPage(
    joinPage(
      prefix,
      incoming.filter((item) => {
        const id = streamTimelineItemIdentity(item);
        return id === null || !newerTools.has(id);
      }),
    ),
    suffix,
  );
  const cursor =
    startSeq === null || endSeq === null
      ? null
      : retain && previous
        ? includeRange(previous, { startSeq, endSeq, hasOlder: page.hasOlder })
        : { epoch, startSeq, endSeq };
  // A backfill that leaves the loaded end in place says nothing new about that end. Live rows
  // within the Host's reported window may still be on their way.
  const newer =
    direction === "before" && retain && previous && cursor?.endSeq === previous.endSeq
      ? current.newer
      : cursor !== null && cursor.endSeq < window.maxSeq;
  const replacement = replaceWithCanonicalStream({
    canonical,
    previousTail: current.tail,
    previousHead: current.head,
    sendingClientMessageIds: [],
    preserveContinuity:
      (!previous && !page.reset) ||
      (previous?.epoch === epoch && (window.maxSeq >= previous.endSeq || direction !== "tail")),
    // Only sequences actually present in `canonical` are covered; live `head` rows past it stay.
    canonicalCoverage: { epoch, endSeq: canonicalEndSeq(endSeq, suffix) },
  });
  return { ...replacement, cursor, older, newer } as const;
}
