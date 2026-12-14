import { assistantResponseText } from "@stoa/agent-core/stream-viewport";
import type { StreamItem } from "@stoa/agent-core/transcript";
import { expect, test } from "vitest";

const at = new Date(4_400);
const say = (id: string, text: string, turnId: string): StreamItem => ({
  kind: "assistant_message",
  id,
  text,
  timestamp: at,
  turnId,
});
const search = (turnId: string): StreamItem => ({
  kind: "tool_call",
  id: "grep",
  timestamp: at,
  turnId,
  payload: {
    source: "agent",
    data: {
      provider: "codex",
      callId: "grep",
      name: "grep",
      status: "completed",
      error: null,
      detail: { type: "search", query: "TODO" },
    },
  },
});

test("copying an answer joins the turn's answers around its work", () => {
  const rows = [
    say("plan", "Looking for leftovers.", "sweep"),
    search("sweep"),
    say("done", "None left.", "sweep"),
  ];
  expect(assistantResponseText(rows, 2)).toBe("Looking for leftovers.\n\nNone left.");
});

test("copying an answer leaves out the answers of an earlier turn", () => {
  const rows = [
    say("plan", "Looking for leftovers.", "sweep"),
    search("recheck"),
    say("done", "None left.", "recheck"),
  ];
  expect(assistantResponseText(rows, 2)).toBe("None left.");
});
