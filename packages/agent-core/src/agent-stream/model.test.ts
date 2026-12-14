import { layoutConversationWindow } from "@stoa/agent-core/conversation-window";
import type { StreamItem } from "@stoa/agent-core/transcript";
import { expect, test } from "vitest";

function row(
  role: "user_message" | "assistant_message",
  id: string,
  position: number,
): Extract<StreamItem, { kind: "user_message" | "assistant_message" }> {
  return { kind: role, id, text: `Line ${id}`, timestamp: new Date(10_000 + position * 2_000) };
}

function history(count: number) {
  return Array.from({ length: count }, (_, index) => [
    row("user_message", `prompt-${index}`, index * 2),
    row("assistant_message", `response-${index}`, index * 2 + 1),
  ]).flat();
}

const draw = (
  tail: StreamItem[],
  options: Partial<Parameters<typeof layoutConversationWindow>[0]> = {},
) =>
  layoutConversationWindow({
    tail,
    head: [],
    running: false,
    runningSince: null,
    compact: false,
    ...options,
  });

test("a requested history window derives rows and timing only inside the shown range", () => {
  const saved = history(5);
  const { history: window, segments, times } = draw(saved, { historyStart: 4 });
  expect(window).toEqual(saved.slice(4));
  expect(segments.historyVirtualized).toEqual([]);
  expect(times.byRow.has("response-1")).toBe(false);
  expect(times.byRow.get("response-2")).toEqual({
    endedAt: saved[5]?.timestamp,
    workedMs: 2_000,
  });
});

test.each([false, true])(
  "the live head is separate from retained conversation rows (compact=%s)",
  (compact) => {
    const saved = history(60);
    const head = [row("assistant_message", "streamed", 120)];
    const { history: retained, segments } = draw(saved, { head, compact, running: true });
    expect(retained).toBe(saved);
    expect(segments.liveHead).toBe(head);
    expect(segments.historyMounted.length).toBeGreaterThan(0);
    if (compact) {
      expect(segments.historyMounted).toBe(saved);
      expect(segments.historyVirtualized).toEqual([]);
    } else expect(segments.historyVirtualized.length).toBeGreaterThan(0);
  },
);

test.each(
  [false, true].flatMap((compact) => [0, 40].map((historyStart) => ({ compact, historyStart }))),
)(
  "streamed changes keep the current history window and time index ($compact, $historyStart)",
  ({ compact, historyStart }) => {
    const runningRow = row("user_message", "in-progress", 60);
    const saved = [...history(30), runningRow];
    const runningSince = runningRow.timestamp;
    const live = row("assistant_message", "typing", 61);
    const options = { compact, historyStart, runningSince, running: true };
    const initial = draw(saved, { ...options, head: [live] });
    const current = draw(saved, { ...options, head: [{ ...live, text: "New delta" }] });
    expect(current.history).toBe(initial.history);
    expect(current.segments.historyMounted).toBe(initial.segments.historyMounted);
    expect(current.times.byRow).toBe(initial.times.byRow);
    expect(current.times.runningSince).toBe(runningSince);
    expect(current.times.byRow.has("typing")).toBe(false);
    expect(current.history).toEqual(saved.slice(historyStart));
    expect(current.times.byRow.has("response-0")).toBe(historyStart === 0);
    expect(current.times.byRow.get("response-29")?.workedMs).toBe(2_000);
  },
);

test.each([false, true])(
  "closing a live reply times it across the committed split (compact=%s)",
  (compact) => {
    const question = row("user_message", "new-prompt", 30);
    const answer = row("assistant_message", "new-reply", 33);
    const done = draw([question], { head: [answer], compact });
    expect(done.times.runningSince).toBeNull();
    expect(done.times.byRow.get(answer.id)).toEqual({
      endedAt: answer.timestamp,
      workedMs: 6_000,
    });
  },
);

test("steering without a reply does not create completion timing", () => {
  const saved = [row("user_message", "question", 0), row("user_message", "clarification", 2)];
  expect(draw(saved).times.byRow.size).toBe(0);
});
