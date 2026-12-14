/**
 * A finished turn folds the work before its last answer into one summary row (the chat display's
 * default); what started a turn and what interrupts it stay in view.
 */
import {
  continuesTurn,
  isTurnBoundary,
  isTurnTrigger,
  startsNewTurn,
} from "@stoa/agent-core/agent-stream/turn-membership";
import { runSummaryLabel } from "@stoa/agent-core/tool-calls/detail-level/overview/label";
import type { StreamItem, ToolCallItem } from "@stoa/agent-core/transcript";
import { fixtureTime, rowIds, rows } from "@stoa/agent-core/transcript-fixtures";
import { type CollapseTurnsInput, collapseTurns } from "@stoa/agent-core/turn-folding";
import { describe, expect, test } from "vitest";

function fold(tail: StreamItem[], options: Partial<Omit<CollapseTurnsInput, "tail">> = {}) {
  return collapseTurns({
    tail,
    isLatestTurnOpen: false,
    expandedHostIds: new Set(),
    getGroupedCalls: () => undefined,
    previousSummaryRowsByHostId: new Map(),
    ...options,
  });
}

const message = (id: string, turnId?: string): ToolCallItem =>
  rows.tool(id, {
    turnId,
    name: "agent_message",
    agentMessage: { event: "finished", sender: { id: "worker" }, text: "Done" },
  });

describe("what belongs to a turn", () => {
  test("a prompt, a heartbeat or another session's message starts a turn", () => {
    expect(isTurnTrigger(rows.user("u"))).toBe(true);
    expect(isTurnTrigger(rows.tool("beat", { name: "heartbeat" }))).toBe(true);
    expect(isTurnTrigger(message("msg"))).toBe(true);
    expect(isTurnTrigger(rows.tool("call"))).toBe(false);
    expect(isTurnTrigger(rows.answer("a"))).toBe(false);
  });

  test.each([
    { next: rows.tool("same", { turnId: "first" }), joins: true },
    { next: rows.tool("beat", { turnId: "first", name: "heartbeat" }), joins: true },
    { next: rows.user("steer", { turnId: "first" }), joins: true },
    { next: rows.tool("other", { turnId: "second" }), joins: false },
    { next: rows.tool("unturned"), joins: true },
    { next: rows.tool("old-beat", { name: "heartbeat" }), joins: false },
    { next: message("old-message"), joins: false },
  ])("$next.id after a row of turn `first` continues it: $joins", ({ next, joins }) => {
    const before = rows.answer("earlier", { turnId: "first" });
    expect(continuesTurn(before, next)).toBe(joins);
    expect(isTurnBoundary(before, next)).toBe(!joins);
    expect(startsNewTurn(next, before)).toBe(!joins);
  });

  test("nothing continues from or into nothing", () => {
    expect(continuesTurn(null, rows.answer("a"))).toBe(false);
    expect(isTurnBoundary(null, rows.answer("a"))).toBe(false);
    expect(startsNewTurn(rows.answer("a"), null)).toBe(true);
  });
});

describe("folding finished turns", () => {
  const turn = [
    rows.user("prompt"),
    rows.thought("think"),
    rows.answer("aside"),
    rows.tool("stat"),
    rows.tool("diff"),
    rows.answer("final"),
    rows.tool("after"),
  ];

  test("the work before the last answer folds behind a summary of it", () => {
    const result = fold(turn);
    expect(rowIds(result.tail)).toEqual(["prompt", "turn-summary:prompt", "final", "after"]);
    const summary = result.summaryRowsByHostId.get("prompt");
    expect(result.tail[1]).toBe(summary);
    expect(summary).toEqual({
      kind: "turn_summary",
      id: "turn-summary:prompt",
      hostId: "prompt",
      timestamp: fixtureTime(),
      expanded: false,
      tools: {
        thoughtCount: 1,
        commandCount: 2,
        editedFileCount: 0,
        readFileCount: 0,
        searchCount: 0,
        otherToolCount: 0,
        failedCallCount: 0,
      },
    });
    expect([...result.hostIdByHiddenRowId]).toEqual(
      ["think", "aside", "stat", "diff"].map((id) => [id, "prompt"]),
    );
    expect([...result.hostIdByFoldedMessageId.keys()]).toEqual(["think", "aside", "stat", "diff"]);
    expect(result.nestedItemIds.size).toBe(0);
  });

  test("an opened summary shows its work nested under it", () => {
    const result = fold(turn, { expandedHostIds: new Set(["prompt"]) });
    expect(rowIds(result.tail)).toEqual([
      "prompt",
      "turn-summary:prompt",
      "think",
      "aside",
      "stat",
      "diff",
      "final",
      "after",
    ]);
    expect(result.tail[1]).toMatchObject({ expanded: true });
    expect([...result.nestedItemIds]).toEqual(["think", "aside", "stat", "diff"]);
    expect(result.hostIdByHiddenRowId.size).toBe(0);
    expect(result.hostIdByFoldedMessageId.get("aside")).toBe("prompt");
  });

  test.each([
    [rows.user("alone"), rows.answer("reply")],
    [rows.user("think"), rows.thought("plan"), rows.answer("reply")],
    [rows.user("no-answer"), rows.tool("running")],
    [rows.tool("before-any-prompt"), rows.answer("reply")],
  ])("a turn with nothing to fold, or no answer, stays as it is (%#)", (...tail) => {
    const result = fold(tail);
    expect(result.tail).toBe(tail);
    expect(result.summaryRowsByHostId.size).toBe(0);
  });

  test("an earlier answer alone is worth folding", () => {
    const tail = [rows.user("q"), rows.answer("first"), rows.answer("last")];
    expect(rowIds(fold(tail).tail)).toEqual(["q", "turn-summary:q", "last"]);
  });

  test("a turn opened by another session's message folds; promptless follow-ups do not fold or swallow the prior turn", () => {
    const byMessage = [
      message("msg", "t"),
      rows.tool("work", { turnId: "t" }),
      rows.answer("done", { turnId: "t" }),
    ];
    expect(rowIds(fold(byMessage).tail)).toEqual(["msg", "turn-summary:msg", "done"]);
    const byAnswer = [
      rows.answer("a", { turnId: "x" }),
      rows.tool("work", { turnId: "y" }),
      rows.answer("b", { turnId: "y" }),
    ];
    expect(fold(byAnswer).tail).toBe(byAnswer);
    const followup = [
      rows.user("prompt", { turnId: "t1" }),
      rows.tool("bg", { turnId: "t1" }),
      rows.answer("started", { turnId: "t1" }),
      rows.thought("thinking", { turnId: "f1" }),
      rows.answer("finished", { turnId: "f1" }),
      rows.tool("check-1", { turnId: "f2" }),
      rows.tool("check-2", { turnId: "f2" }),
      rows.answer("second", { turnId: "f2" }),
    ];
    expect(rowIds(fold(followup).tail)).toEqual([
      "prompt",
      "turn-summary:prompt",
      "started",
      "thinking",
      "finished",
      "check-1",
      "check-2",
      "second",
    ]);
  });

  test("only the latest turn may still be open", () => {
    const earlier = [rows.user("archived"), rows.tool("read"), rows.answer("saved")];
    const latest = [rows.user("more"), rows.tool("writing"), rows.answer("partial")];
    const result = fold([...earlier, ...latest], { isLatestTurnOpen: true });
    expect(rowIds(result.tail)).toEqual([
      "archived",
      "turn-summary:archived",
      "saved",
      "more",
      "writing",
      "partial",
    ]);
  });

  test("Host turn ids end a turn even without a prompt", () => {
    const tail = [
      ...[rows.user("p"), rows.tool("read"), rows.answer("saved")].map((row) => ({
        ...row,
        turnId: "closed",
      })),
      rows.tool("beat", { turnId: "next", name: "heartbeat" }),
    ];
    expect(rowIds(fold(tail, { isLatestTurnOpen: true }).tail)).toEqual([
      "p",
      "turn-summary:p",
      "saved",
      "beat",
    ]);
  });

  test("steering, other sessions' messages and compaction stay in view inside a folded turn", () => {
    const at = { turnId: "t" };
    const tail = [
      rows.user("main", at),
      rows.tool("create", {
        ...at,
        name: "mcp__custom__create_agent",
        detail: { type: "unknown", input: {}, output: null },
      }),
      rows.user("steer", at),
      message("finished", "t"),
      rows.compaction("compact", at),
      rows.tool("inspect", at),
      rows.answer("ready", at),
    ];
    const result = fold(tail);
    expect(rowIds(result.tail)).toEqual([
      "main",
      "turn-summary:main",
      "steer",
      "finished",
      "compact",
      "ready",
    ]);
    expect(result.tail[1]).toMatchObject({
      turnId: "t",
      tools: { commandCount: 1, otherToolCount: 1 },
    });
    expect(result.hostIdByHiddenRowId.has("steer")).toBe(false);
    expect(result.hostIdByFoldedMessageId.has("compact")).toBe(false);
  });

  test("a grouped run counts and, opened, shows every call in it", () => {
    const first = rows.tool("one");
    const run = [
      first,
      rows.tool("two", { status: "failed" }),
      rows.tool("three", { status: "failed" }),
    ];
    const tail = [rows.user("q"), first, rows.answer("result")];
    const grouped = (id: string) => (id === "one" ? run : undefined);
    const closed = fold(tail, { getGroupedCalls: grouped });
    const summary = closed.summaryRowsByHostId.get("q");
    if (!summary) throw new Error("Expected a folded turn");
    expect(runSummaryLabel(summary.tools)).toEqual({
      label: "셸 명령 3개 실행",
      failureLabel: "실패 2",
    });
    expect(rowIds(closed.tail)).toEqual(["q", "turn-summary:q", "result"]);
    const open = fold(tail, { getGroupedCalls: grouped, expandedHostIds: new Set(["q"]) });
    expect(rowIds(open.tail)).toEqual(["q", "turn-summary:q", "one", "two", "three", "result"]);
  });
});

describe("summary identity", () => {
  const earlierPrompt = rows.user("old");
  const earlier = [earlierPrompt, rows.tool("previous"), rows.answer("done")];
  const latestAnswer = rows.answer("answer");
  const latest = [rows.user("last"), rows.tool("latest"), latestAnswer];

  test("a summary is kept while its facts hold, and replaced when they change", () => {
    const open = fold([...earlier, ...latest], { isLatestTurnOpen: true });
    const closed = fold([...earlier, ...latest], {
      previousSummaryRowsByHostId: open.summaryRowsByHostId,
    });
    expect(closed.summaryRowsByHostId.get("old")).toBe(open.summaryRowsByHostId.get("old"));
    const more = fold([...earlier, ...latest.slice(0, 2), rows.tool("more"), latestAnswer], {
      previousSummaryRowsByHostId: closed.summaryRowsByHostId,
    });
    expect(more.summaryRowsByHostId.get("old")).toBe(open.summaryRowsByHostId.get("old"));
    expect(more.summaryRowsByHostId.get("last")).not.toBe(closed.summaryRowsByHostId.get("last"));
    const opened = fold(earlier, {
      previousSummaryRowsByHostId: more.summaryRowsByHostId,
      expandedHostIds: new Set(["old"]),
    });
    expect(opened.summaryRowsByHostId.get("old")).not.toBe(more.summaryRowsByHostId.get("old"));
  });

  test("a prompt's Host position, once known, moves to its summary", () => {
    const live = fold(earlier);
    const cursor = { epoch: "committed", seq: 71 };
    const placed = [{ ...earlierPrompt, timelineCursor: cursor }, ...earlier.slice(1)];
    const canonical = fold(placed, { previousSummaryRowsByHostId: live.summaryRowsByHostId });
    expect(canonical.tail[1]).toMatchObject({ timelineCursor: cursor });
    expect(canonical.tail[1]).not.toBe(live.tail[1]);
    const again = fold(placed, { previousSummaryRowsByHostId: canonical.summaryRowsByHostId });
    expect(again.tail[1]).toBe(canonical.tail[1]);
  });

  test("a summary follows its prompt's time and turn", () => {
    const first = fold(earlier);
    const moved = [
      { ...earlierPrompt, timestamp: fixtureTime(5), turnId: "t" },
      ...earlier.slice(1),
    ];
    const second = fold(moved, { previousSummaryRowsByHostId: first.summaryRowsByHostId });
    expect(second.tail[1]).toMatchObject({ timestamp: fixtureTime(5), turnId: "t" });
  });
});
