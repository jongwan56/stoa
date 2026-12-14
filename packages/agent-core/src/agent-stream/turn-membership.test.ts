import { continuesTurn } from "@stoa/agent-core/agent-stream/turn-membership";
import { layoutStream } from "@stoa/agent-core/conversation-layout";
import { layoutConversationWindow } from "@stoa/agent-core/conversation-window";
import type { StreamItem } from "@stoa/agent-core/transcript";
import { expect, test } from "vitest";

const sent = (milliseconds: number) => new Date(12_000 + milliseconds);

function note(
  kind: "user_message" | "assistant_message",
  id: string,
  when: number,
  turnId?: string,
): StreamItem {
  return { kind, id, text: `Message: ${id}`, timestamp: sent(when), turnId };
}

function call(id: string, when: number, turnId?: string, mode?: "heartbeat" | "child"): StreamItem {
  return {
    kind: "tool_call",
    id,
    timestamp: sent(when),
    turnId,
    payload: {
      source: "agent",
      data: {
        provider: "codex",
        callId: id,
        name: mode === "heartbeat" ? "heartbeat" : "shell",
        status: "running",
        error: null,
        detail: { type: "shell", command: "git status" },
        ...(mode === "child"
          ? {
              agentMessage: {
                event: "finished" as const,
                sender: { id: "review" },
                text: "Reviewed",
              },
            }
          : {}),
      },
    },
  };
}

test.each([
  { next: call("regular", 25, "first"), joins: true },
  { next: call("heartbeat", 25, "first", "heartbeat"), joins: true },
  { next: call("next-id", 25, "second"), joins: false },
  { next: call("old-heartbeat", 25, undefined, "heartbeat"), joins: false },
  { next: call("old-child-message", 25, undefined, "child"), joins: false },
])("the next row $next.id joins the preceding Host turn: $joins", ({ next, joins }) => {
  const first = note("assistant_message", "earlier", 12, "first");
  expect(continuesTurn(first, next)).toBe(joins);
});

function render(history: StreamItem[], running: boolean) {
  const { segments, times } = layoutConversationWindow({
    tail: history,
    head: [],
    running,
    runningSince: running ? (history[0]?.timestamp ?? null) : null,
    compact: false,
  });
  const rows = layoutStream({
    history: segments.historyMounted,
    liveHead: segments.liveHead,
    timingByItemId: times.byRow,
    isTurnActive: running,
  });
  return {
    startedAt: times.runningSince,
    times: times.byRow,
    footer: [
      ...[...rows.history, ...rows.liveHead].map((row) => row.completedFooter).filter(Boolean),
      ...(rows.auxiliaryTurnFooter ? [rows.auxiliaryTurnFooter] : []),
    ],
  };
}

test("saved promptless turns still have separate completion footers", () => {
  const closed = render(
    [
      note("user_message", "request", 100, "with-prompt"),
      note("assistant_message", "answer", 700, "with-prompt"),
      call("poll", 1_000, "poll-turn"),
      note("assistant_message", "polled", 1_550, "poll-turn"),
      call("tick", 2_000, "tick-turn"),
      note("assistant_message", "done", 2_300, "tick-turn"),
    ],
    false,
  );
  expect(closed.footer.map((footer) => footer?.itemId)).toEqual(["answer", "polled", "done"]);
  expect(closed.footer.at(-1)?.timing).toEqual({ endedAt: sent(2300), workedMs: null });
});

test.each([false, true])("steering with a visible preface=%s keeps one running turn", (preface) => {
  const turnId = "interactively-steered";
  const history = [
    note("user_message", "request", 30, turnId),
    ...(preface ? [note("assistant_message", "intro", 70, turnId)] : []),
    call("first-command", 100, turnId),
    note("user_message", "steer", 120, turnId),
  ];
  const live = render(history, true);
  expect(live.footer).toEqual([]);
  expect(live.startedAt).toEqual(sent(30));
  const final = render([...history, note("assistant_message", "done", 350, turnId)], false);
  expect(final.footer.map((footer) => footer?.itemId)).toEqual(["done"]);
  expect(final.times.get("done")).toEqual({ endedAt: sent(350), workedMs: 320 });
});
