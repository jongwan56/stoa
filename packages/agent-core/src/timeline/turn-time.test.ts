import type { StreamItem } from "@stoa/agent-core/transcript";
import { conversationTimes } from "@stoa/agent-core/turn-clock";
import { expect, test } from "vitest";

const base = 1_800_000_000_000;
const date = (seconds: number) => new Date(base + seconds * 1_000);

function message(
  role: "user_message" | "assistant_message",
  id: string,
  seconds: number,
  turnId?: string,
): StreamItem {
  return { kind: role, id, text: id, timestamp: date(seconds), turnId };
}

const prompt = (id: string, seconds: number, turnId?: string) =>
  message("user_message", id, seconds, turnId);
const reply = (id: string, seconds: number, turnId?: string) =>
  message("assistant_message", id, seconds, turnId);

const clock = (tail: StreamItem[], head: StreamItem[] = [], startedAt?: Date | null) =>
  conversationTimes({
    tail,
    head,
    running: startedAt != null,
    runningSince: startedAt ?? null,
  });

test("a just-submitted prompt starts the running clock before anything has been persisted", () => {
  const first = prompt("submit", 12);
  expect(clock([], [first], first.timestamp)).toEqual({
    runningSince: first.timestamp,
    byRow: new Map(),
  });
});

test.each([0, 1, 2, 3])("finished splits at row %i produce identical completion times", (cut) => {
  const history = [
    prompt("request", 10),
    reply("intro", 13),
    reply("answer", 18),
    prompt("follow-up", 25),
  ];
  expect(clock(history.slice(0, cut), history.slice(cut)).byRow).toEqual(
    new Map([
      ["intro", { endedAt: date(18), workedMs: 8_000 }],
      ["answer", { endedAt: date(18), workedMs: 8_000 }],
    ]),
  );
});

test("a canonical history page without its prompt can still show the completion time", () => {
  const history = [
    prompt("previous", 10, "previous-turn"),
    reply("full", 18, "previous-turn"),
    reply("retained-start", 30, "partial-turn"),
    reply("retained-end", 31, "partial-turn"),
  ];
  expect(clock(history).byRow).toEqual(
    new Map([
      ["full", { endedAt: date(18), workedMs: 8_000 }],
      ["retained-start", { endedAt: date(31), workedMs: null }],
      ["retained-end", { endedAt: date(31), workedMs: null }],
    ]),
  );
});

test.each([2, 3])("a growing active response reuses the completed index (cut at %i)", (cut) => {
  const history = [prompt("first", 10), reply("saved", 18), prompt("second", 27)];
  const tail = history.slice(0, cut);
  const head = history.slice(cut);
  const render = (seconds: number, startedAt?: Date) =>
    clock(tail, [...head, reply("live", seconds)], startedAt);
  const first = render(28, date(27));
  const next = render(32, date(27));
  expect(next.runningSince).toEqual(date(27));
  expect(next.byRow).toBe(first.byRow);
  expect(next.byRow.get("saved")?.workedMs).toBe(8_000);
  expect(next.byRow.has("live")).toBe(false);

  const completed = render(32);
  expect(completed.runningSince).toBeNull();
  expect(completed.byRow).not.toBe(next.byRow);
  expect(completed.byRow.get("live")).toEqual({ endedAt: date(32), workedMs: 5_000 });
});

test("a newly retained tail leaves earlier timing results intact", () => {
  const history = [prompt("first", 10), reply("one", 18), prompt("second", 24)];
  const before = clock(history).byRow;
  const after = clock([...history, reply("two", 36)]).byRow;
  expect(before.has("two")).toBe(false);
  expect(after.get("two")?.workedMs).toBe(12_000);
});

test("a heartbeat ending with tool activity gets a duration without assistant text", () => {
  const heartbeat: StreamItem = {
    kind: "tool_call",
    id: "wake",
    timestamp: date(2),
    turnId: "heartbeat-01",
    payload: {
      source: "agent",
      data: {
        provider: "claude",
        callId: "wake",
        name: "heartbeat",
        status: "completed",
        error: null,
        detail: { type: "plain_text", text: "Check the open task" },
      },
    },
  };
  const last = { ...heartbeat, id: "inspect", timestamp: date(7) };
  expect(clock([heartbeat, last]).byRow.get("inspect")).toEqual({
    endedAt: date(7),
    workedMs: 5_000,
  });
});

test("replayed rows without timestamps carry neither a duration nor an end time", () => {
  const unstamped: StreamItem[] = [
    { kind: "user_message", id: "q1", text: "q1", timestamp: null, turnId: "t1" },
    { kind: "assistant_message", id: "a1", text: "a1", timestamp: null, turnId: "t1" },
    { kind: "user_message", id: "q2", text: "q2", timestamp: null, turnId: "t2" },
    reply("a2", 40, "t2"),
  ];
  const result = clock(unstamped).byRow;
  expect(result.has("a1")).toBe(false);
  expect(result.get("a2")).toEqual({ endedAt: date(40), workedMs: null });
});
