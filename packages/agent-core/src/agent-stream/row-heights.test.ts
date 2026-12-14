import {
  forgetAnswerHeights,
  measuredAnswerHeight,
  rememberAnswerHeight,
  rowHeightGuess,
} from "@stoa/agent-core/message-measurements";
import type { StreamItem } from "@stoa/agent-core/transcript";
import { READING_WIDTH } from "@stoa/agent-core/ui-tokens";
import { afterEach, expect, test } from "vitest";

const at = new Date(2_000);
afterEach(forgetAnswerHeights);

test("an answer drawn once keeps its height for the same words at the same width", () => {
  const words = "Two findings.\n\nBoth are in the parser.";
  expect(rememberAnswerHeight({ markdown: words, width: 560.4, height: 157.2 })).toBe(158);
  expect(measuredAnswerHeight(words, 560)).toBe(158);
  expect(measuredAnswerHeight(words, 561)).toBeNull();
  expect(measuredAnswerHeight(`${words} One more.`, 560)).toBeNull();
  forgetAnswerHeights();
  expect(measuredAnswerHeight(words, 560)).toBeNull();
});

test("nothing is kept for empty words, no width or no height", () => {
  expect(rememberAnswerHeight({ markdown: "", width: 560, height: 40 })).toBeNull();
  expect(rememberAnswerHeight({ markdown: "Done.", width: 0, height: 40 })).toBeNull();
  expect(rememberAnswerHeight({ markdown: "Done.", width: 560, height: 0 })).toBeNull();
});

test("an undrawn answer reserves a default height until one is drawn at its width", () => {
  const answer: StreamItem = {
    kind: "assistant_message",
    id: "a",
    text: "Chart:\n\n![c](c.png)",
    timestamp: at,
  };
  expect(rowHeightGuess(answer, 602)).toBe(220);
  rememberAnswerHeight({ markdown: answer.text, width: 602, height: 580 });
  expect(rowHeightGuess(answer, 602)).toBe(580);
  expect(rowHeightGuess(answer, 320)).toBe(220);
});

test("work rows reserve a line; a prompt with an image reserves room for it", () => {
  const prompt: StreamItem = { kind: "user_message", id: "p", text: "Plot this", timestamp: at };
  const image = {
    id: "plot",
    mimeType: "image/png",
    storageType: "web-indexeddb" as const,
    storageKey: "plot-blob",
    createdAt: at.getTime(),
  };
  const call: StreamItem = {
    kind: "tool_call",
    id: "c",
    timestamp: at,
    payload: {
      source: "agent",
      data: {
        provider: "claude",
        callId: "c",
        name: "Read",
        status: "completed",
        error: null,
        detail: { type: "read", filePath: "src/plot.ts" },
      },
    },
  };
  const rows: StreamItem[] = [
    call,
    { kind: "thought", status: "ready", id: "t", timestamp: at, text: "Weighing" },
    prompt,
    { ...prompt, id: "p2", images: [image] },
  ];
  expect(rows.map((row) => rowHeightGuess(row, READING_WIDTH))).toEqual([40, 40, 96, 220]);
});
