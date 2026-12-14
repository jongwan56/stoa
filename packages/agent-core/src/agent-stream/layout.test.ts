import { layoutStream, type StreamLayout } from "@stoa/agent-core/conversation-layout";
import type { StreamItem, ToolCallItem } from "@stoa/agent-core/transcript";
import { conversationTimes } from "@stoa/agent-core/turn-clock";
import { describe, expect, test } from "vitest";

const time = (n: number) => new Date(Date.UTC(2026, 10, 20, 9, 0, n));
function row(
  kind: "assistant_message" | "user_message",
  id: string,
  timestamp: number,
  turnId?: string,
): StreamItem {
  return { kind, id, text: id, timestamp: time(timestamp), ...(turnId ? { turnId } : {}) };
}
const request = (sequence: number, turnId?: string) =>
  row("user_message", `request-${sequence}`, sequence, turnId);
const response = (sequence: number, turnId?: string) =>
  row("assistant_message", `answer-${sequence}`, sequence, turnId);
function shell(sequence: number, turnId?: string): ToolCallItem {
  const id = `tool-${sequence}`;
  return {
    kind: "tool_call",
    id,
    timestamp: time(sequence),
    ...(turnId ? { turnId } : {}),
    payload: {
      source: "agent",
      data: {
        provider: "codex",
        callId: id,
        name: "shell",
        detail: { type: "shell", command: "cargo test" },
        error: null,
        status: "completed",
      },
    },
  };
}
const timing = (ids: readonly string[]) =>
  new Map(ids.map((id) => [id, { workedMs: 9_000, endedAt: time(10) }]));

function arrange(
  ordered: StreamItem[],
  {
    split = ordered.length,
    active = false,
    finished = [],
  }: {
    split?: number;
    active?: boolean;
    finished?: readonly string[];
  } = {},
) {
  return layoutStream({
    history: ordered.slice(0, split),
    liveHead: ordered.slice(split),
    timingByItemId: timing(finished),
    isTurnActive: active,
  });
}
const rows = (layout: StreamLayout) => [...layout.history, ...layout.liveHead];
function location(layout: StreamLayout, id: string) {
  const placement = rows(layout).find(({ item }) => item.id === id);
  if (!placement) throw new Error(`No transcript row for ${id}`);
  return placement;
}
function footers(layout: StreamLayout) {
  return {
    inline: Object.fromEntries(
      rows(layout).flatMap(({ item, completedFooter }) =>
        completedFooter ? [[item.id, completedFooter.itemId]] : [],
      ),
    ),
    auxiliary: layout.auxiliaryTurnFooter?.itemId ?? null,
  };
}

describe("turn footer placement", () => {
  test.each([
    ["interrupted", "notification", "Interrupted · What should Claude do instead?"],
    ["failed", "error", "Request failed"],
  ] as const)(
    "keeps the answer's spacing when a %s marker precedes a notice",
    (outcome, sourceType, message) => {
      const answer = response(2, "t");
      const marker: StreamItem = {
        kind: "turn_outcome",
        id: "end",
        outcome,
        timestamp: time(3),
        turnId: "t",
      };
      const notice: StreamItem = {
        kind: "notification",
        id: "notice",
        sourceType,
        message,
        timestamp: time(4),
        turnId: "t",
        level: sourceType === "error" ? "error" : "info",
      };
      const before = arrange([answer, notice]);
      for (const split of [1, 2, 3]) {
        const layout = arrange([answer, marker, notice], { split });
        expect(location(layout, answer.id)).toMatchObject({
          belowItem: notice,
          gapBelow: location(before, answer.id).gapBelow,
          assistantSpacing: "default",
          completedFooter: null,
        });
        expect(location(layout, notice.id).completedFooter?.outcome).toBe(outcome);
        expect(location(layout, marker.id).completedFooter).toBeNull();
      }
      const history = [answer];
      const timingByItemId = timing([marker.id]);
      const draw = (liveHead: StreamItem[]) =>
        layoutStream({ history, liveHead, timingByItemId, isTurnActive: false });
      expect(location(draw([marker]), answer.id).assistantSpacing).toBe("compactBottom");
      expect(location(draw([marker, notice]), answer.id).assistantSpacing).toBe("default");
    },
  );

  test("one footer follows the recorded turn with no answer even across the live boundary", () => {
    const tail: StreamItem[] = [
      request(1, "failed"),
      { kind: "turn_outcome", id: "end", outcome: "failed", timestamp: time(4), turnId: "failed" },
      {
        kind: "notification",
        sourceType: "error",
        id: "error",
        level: "error",
        message: "Request failed",
        turnId: "failed",
        timestamp: time(5),
      },
    ];
    const head = [request(5, "next"), response(6, "next")];
    const { byRow } = conversationTimes({ tail, head, running: true, runningSince: time(5) });
    const layout = layoutStream({
      history: tail,
      liveHead: head,
      isTurnActive: true,
      timingByItemId: byRow,
    });
    expect(layout.auxiliaryTurnFooter).toBeNull();
    expect(
      rows(layout)
        .filter((row) => row.completedFooter)
        .map((row) => row.item.id),
    ).toEqual(["error"]);
    expect(location(layout, "error").completedFooter).toMatchObject({
      outcome: "failed",
      timing: { endedAt: time(4), workedMs: 3_000 },
    });
    const stillRunning = layoutStream({
      history: tail,
      liveHead: [],
      isTurnActive: true,
      activeTurnId: "failed",
      timingByItemId: byRow,
    });
    expect(location(stillRunning, "error").completedFooter).toBeNull();
  });

  test("a completed reply and the next tool-only turn each retain their own footer", () => {
    const layout = arrange([response(1, "first"), shell(2, "second")], { finished: ["answer-1"] });
    expect(footers(layout)).toEqual({ inline: { "answer-1": "answer-1" }, auxiliary: "tool-2" });
  });

  test("changing only the first live row's turn still revises retained history", () => {
    const retained = [response(1, "old")];
    const live = [request(2, "old")];
    const timingByItemId = timing(["answer-1"]);
    const draw = () =>
      layoutStream({ history: retained, liveHead: live, timingByItemId, isTurnActive: true });
    const joined = draw();
    live[0] = request(2, "new");
    const separated = draw();
    expect(footers(joined)).toEqual({ inline: {}, auxiliary: null });
    expect(footers(separated)).toEqual({ inline: { "answer-1": "answer-1" }, auxiliary: null });
  });

  test("history and the live end share just the latest footer", () => {
    const layout = arrange([request(1), response(2), response(3)], {
      split: 2,
      finished: ["answer-2", "answer-3"],
    });
    expect(footers(layout)).toEqual({ inline: {}, auxiliary: "answer-3" });
    expect(location(layout, "answer-2")).toMatchObject({
      belowItem: { id: "answer-3" },
      completedFooter: null,
      assistantSpacing: "default",
    });
    expect(location(layout, "answer-3").assistantSpacing).toBe("compactBottom");
  });

  test("a steer accepted in the active turn keeps its response in that turn", () => {
    const layout = arrange([request(1, "active"), response(2, "active"), request(3, "active")], {
      active: true,
      finished: ["answer-2"],
    });
    expect(footers(layout)).toEqual({ inline: {}, auxiliary: null });
  });

  test.each([false, true])(
    "the footer for a completed response sits before the next request (tool present: %s)",
    (withTool) => {
      const history = [request(1), response(2), ...(withTool ? [shell(3)] : []), request(4)];
      const footerAt = withTool ? "tool-3" : "answer-2";
      for (const split of [history.length, 2]) {
        const layout = arrange(history, { split, finished: ["answer-2"] });
        expect(location(layout, footerAt).belowItem?.id).toBe("request-4");
        expect(footers(layout)).toEqual({ inline: { [footerAt]: "answer-2" }, auxiliary: null });
      }
    },
  );

  test("when a turn has several answers, the footer belongs to the last answer and the last visible row", () => {
    const content = [request(1), response(2), shell(3), response(4), shell(5), request(6)];
    expect(footers(arrange(content, { finished: ["answer-2", "answer-4"] }))).toEqual({
      inline: { "tool-5": "answer-4" },
      auxiliary: null,
    });
  });

  test("each completed turn retains exactly one footer after its own visible end", () => {
    const content = [request(1), response(2), request(3), response(4), shell(5), request(6)];
    expect(footers(arrange(content, { finished: ["answer-2", "answer-4"] }))).toEqual({
      inline: { "answer-2": "answer-2", "tool-5": "answer-4" },
      auxiliary: null,
    });
  });

  test.each([false, true])(
    "a finished latest turn has one auxiliary footer even with a trailing tool (%s)",
    (withTool) => {
      const content = [request(1), response(2), ...(withTool ? [shell(3)] : [])];
      const finished = ["answer-2"];
      expect(footers(arrange(content, { finished }))).toEqual({
        inline: {},
        auxiliary: "answer-2",
      });
      expect(footers(arrange(content, { finished, active: true }))).toEqual({
        inline: {},
        auxiliary: null,
      });
    },
  );
});

describe("row layout across the retained and live boundary", () => {
  test("only the current answer row streams until the turn completes", () => {
    const transcript = [request(1), response(2), response(3)];
    const active = arrange(transcript, { split: 2, active: true });
    const settled = arrange(transcript, { split: 2 });
    expect(rows(active).map(({ phase }) => phase)).toEqual(["complete", "complete", "streaming"]);
    expect(rows(settled).map(({ phase }) => phase)).toEqual(["complete", "complete", "complete"]);
  });

  test.each([
    [response(2), response(3), response(4)],
    [
      shell(2),
      { kind: "thought", id: "check", text: "Review", status: "ready", timestamp: time(3) },
      response(4),
    ],
  ] satisfies StreamItem[][])(
    "moving the retained boundary leaves adjacency and spacing intact",
    (...steps) => {
      const timeline = [request(1), ...steps];
      const split = arrange(timeline, { split: 2, active: true });
      const single = arrange(timeline, { active: true });
      const geometry = (layout: StreamLayout) =>
        rows(layout).map(({ item, belowItem, gapBelow, assistantSpacing }) => ({
          id: item.id,
          next: belowItem?.id,
          gapBelow,
          assistantSpacing,
        }));
      expect(geometry(split)).toEqual(geometry(single));
    },
  );

  test("additional work changes only the neighboring layout entry", () => {
    const content = [request(1), shell(2), shell(3)];
    const first = arrange(content);
    const next = arrange([...content, shell(4)]);
    expect(location(next, "request-1")).toBe(location(first, "request-1"));
    expect(location(next, "tool-2")).toBe(location(first, "tool-2"));
    expect(location(next, "tool-3")).not.toBe(location(first, "tool-3"));
  });
});
