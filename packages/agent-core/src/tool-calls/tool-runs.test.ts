/**
 * Consecutive calls (and reasoning, unless it is shown open) of one turn draw as one run: the
 * conversation keeps a single row, named by the run's first call, and the run describes the rest.
 * Settled history is grouped once; the streaming head only extends or adds runs.
 */

import {
  groupLiveToolCalls,
  prepareGroupedHistory,
  type ToolCallRun,
} from "@stoa/agent-core/tool-runs";
import type { StreamItem } from "@stoa/agent-core/transcript";
import { fixtureTime, rowIds, rows } from "@stoa/agent-core/transcript-fixtures";
import { describe, expect, test } from "vitest";

const build = (run: ToolCallRun) => run;

function history(tail: StreamItem[], showReasoning = false) {
  const grouped = prepareGroupedHistory({
    tail,
    buildGroup: build,
    autoExpandReasoning: showReasoning,
  });
  return {
    grouped,
    live: (head: StreamItem[] = [], active = false) =>
      groupLiveToolCalls({
        history: grouped,
        head,
        isTurnActive: active,
        buildGroup: build,
        autoExpandReasoning: showReasoning,
      }),
  };
}

const call = (id: string, seconds = 0, fields: Parameters<typeof rows.tool>[1] = {}) =>
  rows.tool(id, { timestamp: fixtureTime(seconds), ...fields });

describe("settled history", () => {
  test("a run keeps its first call's id and shows its latest call", () => {
    const tail = [rows.user("q"), call("a", 1), call("b", 2), rows.answer("done")];
    const { grouped } = history(tail);
    expect(rowIds(grouped.tail)).toEqual(["q", "a", "done"]);
    expect(grouped.tail[1]).toEqual({ ...tail[2], id: "a" });
    expect(grouped.groupsByHostId.get("a")).toEqual({
      id: "a",
      calls: [tail[1], tail[2]],
      latest: tail[2],
      isSealed: true,
    });
    expect(grouped.pendingCalls).toEqual([]);
  });

  test("a lone call is no run, and history without runs is returned as it was", () => {
    const tail = [rows.user("q"), call("a"), rows.answer("done")];
    const { grouped } = history(tail);
    expect(grouped.tail).toBe(tail);
    expect(grouped.groupsByHostId.size).toBe(0);
  });

  test("the last run is grouped and also handed on, so live calls can extend it", () => {
    const tail = [rows.answer("before"), call("a"), call("b")];
    const { grouped } = history(tail);
    expect(rowIds(grouped.tail)).toEqual(["before", "a"]);
    expect(grouped.pendingCalls).toEqual([tail[1], tail[2]]);
  });

  test("plans, spoken messages and what starts a turn stand alone", () => {
    const tail = [
      call("a"),
      call("plan", 0, { detail: { type: "plan", text: "Steps" } }),
      call("b"),
      call("voice", 0, { name: " Speak " }),
      call("c"),
      call("beat", 0, { name: "heartbeat" }),
      call("d"),
    ];
    expect(history(tail).grouped.tail).toBe(tail);
  });

  test("a new turn ends a run even between calls", () => {
    const tail = [call("a", 0, { turnId: "one" }), call("b", 0, { turnId: "two" })];
    expect(history(tail).grouped.groupsByHostId.size).toBe(0);
  });

  test("reasoning joins a run unless it is shown open", () => {
    const tail = [rows.thought("think"), call("check")];
    expect(history(tail).grouped.groupsByHostId.get("think")?.calls).toEqual(tail);
    expect(history(tail, true).grouped.tail).toBe(tail);
    expect(history([rows.thought("alone")]).grouped.groupsByHostId.size).toBe(0);
  });
});

describe("the streaming head", () => {
  test("a lone live call becomes a run once a second call joins it", () => {
    const first = call("probe", 1, { status: "running" });
    const second = call("read", 2);
    const empty = history([]);
    const one = empty.live([first], true);
    expect(one.head).toEqual([first]);
    expect(one.groupsByHostId.size).toBe(0);
    const two = empty.live([first, second], true);
    expect(two.head).toEqual([{ ...second, id: "probe" }]);
    expect(two.groupsByHostId.get("probe")).toMatchObject({
      calls: [first, second],
      latest: second,
      isSealed: false,
    });
    expect(two.historyGroupUpdatesByHostId.size).toBe(0);
  });

  test("a live run seals at an answer, or when the turn is over and nothing runs", () => {
    const calls = [call("a"), call("b")];
    const { live } = history([]);
    expect(live(calls, true).groupsByHostId.get("a")?.isSealed).toBe(false);
    expect(live([...calls, rows.answer("done")], true).groupsByHostId.get("a")?.isSealed).toBe(
      true,
    );
    expect(live(calls, false).groupsByHostId.get("a")?.isSealed).toBe(true);
    const running = [call("a"), call("b", 0, { status: "running" })];
    expect(live(running, false).groupsByHostId.get("a")?.isSealed).toBe(false);
    const thinking = [call("a"), rows.thought("t", { status: "loading" })];
    expect(live(thinking, false).groupsByHostId.get("a")?.isSealed).toBe(false);
  });

  test.each([1, 2])(
    "live calls extend the last settled run in place (%s settled calls)",
    (count) => {
      const settled = Array.from({ length: count }, (_, index) => call(`saved-${index}`, index));
      const tail = [rows.answer("earlier"), ...settled];
      const view = history(tail);
      const before = view.live([], true);
      const extra = [call("show", 5), call("fix", 6, { status: "running" })];
      const after = view.live(extra, true);
      expect(after.tail).toBe(before.tail);
      expect(after.head).toEqual([]);
      const run = after.groupsByHostId.get("saved-0");
      expect(run).toMatchObject({
        calls: [...settled, ...extra],
        latest: extra[1],
        isSealed: false,
      });
      expect(after.historyGroupUpdatesByHostId.get("saved-0")).toBe(run);
      if (count === 1) {
        expect(before.tail).toBe(tail);
        expect(before.groupsByHostId.size).toBe(0);
      }
    },
  );

  test("a head that adds nothing to a run leaves the settled runs and rows as they were", () => {
    const { grouped, live } = history([rows.answer("before"), call("a"), call("b")]);
    for (const head of [[rows.answer("answer")], [{ ...rows.answer("answer"), text: "grows" }]]) {
      const view = live(head, true);
      expect(view.tail).toBe(grouped.tail);
      expect(view.head).toBe(head);
      expect(view.groupsByHostId).toBe(grouped.groupsByHostId);
      expect(view.historyGroupUpdatesByHostId.size).toBe(0);
    }
  });

  test("while the turn runs, the last settled run stays open", () => {
    const { grouped, live } = history([rows.answer("before"), call("a"), call("b")]);
    const running = live([], true);
    expect(running.tail).toBe(grouped.tail);
    expect(running.groupsByHostId.get("a")).toMatchObject({ isSealed: false });
    expect(running.historyGroupUpdatesByHostId.get("a")).toBe(running.groupsByHostId.get("a"));
    const idle = live([], false);
    expect(idle.groupsByHostId).toBe(grouped.groupsByHostId);
  });

  test("a new live run beside settled ones reads both, and reports no settled run changed", () => {
    const tail = [call("old"), call("final"), rows.answer("boundary")];
    const { grouped, live } = history(tail);
    const head = [call("one"), call("two")];
    const view = live(head, true);
    expect(view.tail).toBe(grouped.tail);
    expect(view.groupsByHostId.size).toBe(2);
    expect(view.groupsByHostId.get("old")).toBe(grouped.groupsByHostId.get("old"));
    expect(view.groupsByHostId.get("one")?.calls).toEqual(head);
    expect(view.groupsByHostId.has("one")).toBe(true);
    expect(view.groupsByHostId.has("nothing")).toBe(false);
    expect(view.historyGroupUpdatesByHostId.size).toBe(0);
  });

  test("reasoning streaming after a call joins its run unless shown open", () => {
    const probe = call("probe", 0, { turnId: "t" });
    const thought = rows.thought("reasoning", { status: "loading", turnId: "t" });
    const closed = history([probe]).live([thought], true);
    expect(closed.head).toEqual([]);
    expect(closed.groupsByHostId.get("probe")?.calls).toEqual([probe, thought]);
    const open = history([probe], true).live([thought], true);
    expect(open.head).toEqual([thought]);
    expect(open.groupsByHostId.size).toBe(0);
  });

  test("a live call of a new turn starts its own run after the settled one", () => {
    const { live } = history([call("a", 0, { turnId: "one" }), call("b", 0, { turnId: "one" })]);
    const view = live([call("c", 0, { turnId: "two" }), call("d", 0, { turnId: "two" })], true);
    expect(rowIds(view.head)).toEqual(["c"]);
    expect(view.groupsByHostId.get("a")?.calls).toHaveLength(2);
    expect(view.groupsByHostId.get("c")?.calls).toHaveLength(2);
    expect(view.historyGroupUpdatesByHostId.size).toBe(0);
  });
});
