import { mergePaneHistory } from "@stoa/agent-core/pane-history";
import { applyStreamEvent, type StreamItem } from "@stoa/agent-core/transcript";
import type {
  AgentTimelineFetchResult,
  ProjectedTimelineRow,
} from "@stoa/agent-protocol/host-wire";
import { describe, expect, test } from "vitest";

function row(seq: number, text: string): ProjectedTimelineRow {
  return {
    seq,
    seqStart: seq,
    seqEnd: seq,
    sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
    collapsed: [],
    timestamp: "2026-11-20T00:00:00Z",
    item: { type: "user_message", messageId: `input-${seq}`, text },
  };
}

function page(overrides: Partial<AgentTimelineFetchResult> = {}): AgentTimelineFetchResult {
  return {
    epoch: "session",
    direction: "tail",
    reset: false,
    staleCursor: false,
    gap: false,
    window: { minSeq: 1, maxSeq: 10, nextSeq: 11 },
    hasOlder: true,
    hasNewer: false,
    startSeq: 9,
    endSeq: 10,
    rows: [row(9, "last request"), row(10, "latest request")],
    ...overrides,
  };
}

const empty = { tail: [], head: [], cursor: undefined, newer: false };

function requireMerge(...args: Parameters<typeof mergePaneHistory>) {
  const merged = mergePaneHistory(...args);
  if (!merged) throw new Error("expected merged history");
  return merged;
}

describe("Stoa Pane history", () => {
  test("an older search window can be loaded without replacing the latest window", () => {
    const tail = requireMerge(page(), "codex", empty, false);
    const looking = requireMerge(
      page({
        direction: "before",
        hasNewer: true,
        startSeq: 2,
        endSeq: 3,
        rows: [row(2, "first match"), row(3, "second match")],
      }),
      "codex",
      { ...tail, cursor: tail.cursor ?? undefined },
      true,
    );
    expect(looking.cursor).toMatchObject({
      startSeq: 9,
      endSeq: 10,
      retainedRanges: [{ startSeq: 2, endSeq: 3 }],
    });
    expect(looking.newer).toBe(false);
    expect(looking.tail.map((item) => item.kind === "user_message" && item.text)).toEqual([
      "first match",
      "second match",
      "last request",
      "latest request",
    ]);
  });

  test("a before page leaves rows from adjacent pages in place", () => {
    const tail = requireMerge(page(), "codex", empty, false);
    const older = requireMerge(
      page({
        direction: "before",
        window: { minSeq: 1, maxSeq: 11, nextSeq: 12 },
        hasNewer: true,
        startSeq: 8,
        endSeq: 8,
        rows: [row(8, "older request"), row(9, "row outside the page")],
      }),
      "codex",
      { ...tail, cursor: tail.cursor ?? undefined },
      false,
    );
    expect(older.cursor).toMatchObject({ startSeq: 8, endSeq: 10 });
    expect(older.newer).toBe(false);
    expect(older.tail.map((item) => item.kind === "user_message" && item.text)).toEqual([
      "older request",
      "last request",
      "latest request",
    ]);
  });

  test("a restarted timeline discards rows from the prior epoch", () => {
    const tail = requireMerge(page(), "codex", empty, false);
    const restarted = requireMerge(
      page({
        reset: true,
        epoch: "new session",
        startSeq: 1,
        endSeq: 1,
        window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
        rows: [row(1, "new request")],
      }),
      "codex",
      { ...tail, cursor: tail.cursor ?? undefined },
      false,
    );
    expect(restarted.tail).toHaveLength(1);
    expect(restarted.tail[0]).toMatchObject({ kind: "user_message", text: "new request" });
    expect(restarted.cursor).toEqual({ epoch: "new session", startSeq: 1, endSeq: 1 });
  });

  test("backfilling an older page preserves a live head answer and open reasoning", () => {
    const initial = requireMerge(page(), "codex", empty, false);
    const liveAnswer = applyStreamEvent({
      tail: initial.tail,
      head: initial.head,
      event: {
        type: "timeline",
        provider: "codex",
        item: { type: "assistant_message", text: "live follow-up reply" },
      },
      timestamp: new Date("2026-11-20T00:00:05Z"),
      source: "live",
      timelineCursor: { epoch: "session", seq: 11 },
    });
    const cursor = { epoch: "session", startSeq: 9, endSeq: 11 };

    const older = requireMerge(
      page({
        direction: "before",
        window: { minSeq: 1, maxSeq: 11, nextSeq: 12 },
        hasNewer: true,
        startSeq: 7,
        endSeq: 8,
        rows: [row(7, "earlier request"), row(8, "older request")],
      }),
      "codex",
      { tail: liveAnswer.tail, head: liveAnswer.head, cursor, newer: false },
      false,
    );
    expect(older.cursor).toEqual({ epoch: "session", startSeq: 7, endSeq: 11 });
    expect(older.newer).toBe(false);
    expect(older.tail.map((item) => item.kind === "user_message" && item.text)).toEqual([
      "earlier request",
      "older request",
      "last request",
      "latest request",
    ]);
    expect(older.head).toMatchObject([
      { kind: "assistant_message", text: "live follow-up reply", timelineCursor: { seq: 11 } },
    ]);

    // A non-adjacent search window merge also keeps live streaming reasoning open in the head.
    const liveThought = applyStreamEvent({
      tail: initial.tail,
      head: initial.head,
      event: {
        type: "timeline",
        provider: "codex",
        item: { type: "reasoning", text: "checking logs" },
      },
      timestamp: new Date("2026-11-20T00:00:05Z"),
      source: "live",
      timelineCursor: { epoch: "session", seq: 11 },
    });
    const searched = requireMerge(
      page({
        direction: "before",
        window: { minSeq: 1, maxSeq: 11, nextSeq: 12 },
        hasNewer: true,
        startSeq: 2,
        endSeq: 3,
        rows: [row(2, "match one"), row(3, "match two")],
      }),
      "codex",
      { tail: liveThought.tail, head: liveThought.head, cursor, newer: false },
      true,
    );
    expect(searched.head).toMatchObject([
      {
        kind: "thought",
        text: "checking logs",
        status: "loading",
        timelineCursor: { seq: 11 },
      },
    ]);
  });

  test("an after page keeps an earlier live head row when the page does not fold it", () => {
    const initial = requireMerge(page(), "codex", empty, false);
    const live = applyStreamEvent({
      tail: initial.tail,
      head: initial.head,
      event: {
        type: "timeline",
        provider: "codex",
        item: { type: "reasoning", text: "before gap" },
      },
      timestamp: new Date("2026-11-20T00:00:05Z"),
      source: "live",
      timelineCursor: { epoch: "session", seq: 11 },
    });
    const recovered = requireMerge(
      page({
        direction: "after",
        window: { minSeq: 1, maxSeq: 13, nextSeq: 14 },
        hasNewer: false,
        startSeq: 12,
        endSeq: 13,
        rows: [
          {
            seq: 12,
            seqStart: 12,
            seqEnd: 12,
            sourceSeqRanges: [{ startSeq: 12, endSeq: 12 }],
            collapsed: [],
            timestamp: "2026-11-20T00:00:06Z",
            item: {
              type: "tool_call",
              callId: "c1",
              name: "Bash",
              status: "completed",
              error: null,
              detail: { type: "shell", command: "echo hi" },
            },
          },
          {
            seq: 13,
            seqStart: 13,
            seqEnd: 13,
            sourceSeqRanges: [{ startSeq: 13, endSeq: 13 }],
            collapsed: [],
            timestamp: "2026-11-20T00:00:07Z",
            item: { type: "assistant_message", text: "after gap" },
          },
        ],
      }),
      "codex",
      {
        tail: live.tail,
        head: live.head,
        cursor: { epoch: "session", startSeq: 9, endSeq: 11 },
        newer: false,
      },
      false,
    );
    expect(recovered.head).toEqual([]);
    expect(recovered.tail.map((item: StreamItem) => item.kind)).toEqual([
      "user_message",
      "user_message",
      "thought",
      "tool_call",
      "assistant_message",
    ]);
    expect(recovered.tail[2]).toMatchObject({
      kind: "thought",
      text: "before gap",
      status: "ready",
    });

    // When the Host folds seq 11 into the returned row (seqStart..seqEnd 11..13), do not duplicate it.
    const liveAnswer = applyStreamEvent({
      tail: initial.tail,
      head: initial.head,
      event: {
        type: "timeline",
        provider: "codex",
        item: { type: "assistant_message", text: "Hello " },
      },
      timestamp: new Date("2026-11-20T00:00:05Z"),
      source: "live",
      timelineCursor: { epoch: "session", seq: 11 },
    });
    const folded = requireMerge(
      page({
        direction: "after",
        window: { minSeq: 1, maxSeq: 13, nextSeq: 14 },
        hasNewer: false,
        startSeq: 12,
        endSeq: 13,
        rows: [
          {
            seq: 13,
            seqStart: 11,
            seqEnd: 13,
            sourceSeqRanges: [{ startSeq: 11, endSeq: 13 }],
            collapsed: ["assistant_merge"],
            timestamp: "2026-11-20T00:00:07Z",
            item: { type: "assistant_message", text: "Hello world!" },
          },
        ],
      }),
      "codex",
      {
        tail: liveAnswer.tail,
        head: liveAnswer.head,
        cursor: { epoch: "session", startSeq: 9, endSeq: 11 },
        newer: false,
      },
      false,
    );
    const answers = [...folded.tail, ...folded.head].filter(
      (item) => item.kind === "assistant_message",
    );
    expect(answers.map((item) => item.text)).toEqual(["Hello world!"]);
  });

  test("preserves null timestamps on history rows whose provider did not record one", () => {
    const merged = requireMerge(
      page({
        window: { minSeq: 1, maxSeq: 2, nextSeq: 3 },
        hasOlder: false,
        startSeq: 1,
        endSeq: 2,
        rows: [
          {
            seq: 1,
            seqStart: 1,
            seqEnd: 1,
            sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
            collapsed: [],
            turnId: "turn-1",
            timestamp: null,
            item: { type: "user_message", text: "question" },
          },
          {
            seq: 2,
            seqStart: 2,
            seqEnd: 2,
            sourceSeqRanges: [{ startSeq: 2, endSeq: 2 }],
            collapsed: [],
            turnId: "turn-1",
            timestamp: null,
            item: { type: "assistant_message", text: "answer" },
          },
        ],
      }),
      "antigravity",
      { cursor: undefined, tail: [], head: [], newer: false },
      false,
    );
    expect(merged.tail.map((item) => item.timestamp)).toEqual([null, null]);
  });
});
