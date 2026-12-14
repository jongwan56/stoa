import { layoutStream } from "@stoa/agent-core/conversation-layout";
import type { StreamItem } from "@stoa/agent-core/transcript";
import { expect, test } from "vitest";

const rows: StreamItem[] = [
  { kind: "user_message", id: "q", text: "Is the cache safe?", timestamp: new Date(900) },
  {
    kind: "assistant_message",
    id: "a",
    text: "Yes, every write locks.",
    timestamp: new Date(1_350),
  },
];
const time = { endedAt: new Date(1_400), workedMs: 500 };

function layout(running: boolean) {
  return layoutStream({
    history: rows,
    liveHead: [],
    isTurnActive: running,
    timingByItemId: new Map([["a", time]]),
  });
}

test("the last answer sits close above the footer while its turn runs and once it ends", () => {
  for (const running of [true, false])
    expect(layout(running).history.at(-1)?.assistantSpacing).toBe("compactBottom");
});

test("a finished turn's footer shows under its last answer with the turn's time; a running one has none yet", () => {
  expect(layout(true).auxiliaryTurnFooter).toBeNull();
  expect(layout(false).auxiliaryTurnFooter).toMatchObject({ itemId: "a", timing: time });
});
