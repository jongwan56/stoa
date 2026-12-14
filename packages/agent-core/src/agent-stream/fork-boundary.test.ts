import { forkBoundaryAt } from "@stoa/agent-core/fork-boundary";
import type { StreamItem } from "@stoa/agent-core/transcript";
import { describe, expect, test } from "vitest";

const at = new Date("2026-11-22T03:00:00Z");
const place = { epoch: "page-7", seq: 41 };
const rows: StreamItem[] = [
  { kind: "user_message", id: "ask", text: "고쳐 주세요", timestamp: at, messageId: "prompt-1" },
  {
    kind: "assistant_message",
    id: "both",
    text: "고쳤습니다",
    timestamp: at,
    messageId: "reply-1",
    timelineCursor: place,
  },
  { kind: "assistant_message", id: "placed", text: "오류", timestamp: at, timelineCursor: place },
  { kind: "assistant_message", id: "named", text: "다음", timestamp: at, messageId: "reply-2" },
  { kind: "assistant_message", id: "bare", text: "끝", timestamp: at },
];

describe("where a fork from a turn's answer starts", () => {
  test("is the answer's timeline position and message id where the Host forks at positions", () => {
    expect(forkBoundaryAt(rows, 1, true)).toEqual({
      boundaryCursor: place,
      boundaryMessageId: "reply-1",
    });
    expect(forkBoundaryAt(rows, 2, true)).toEqual({ boundaryCursor: place });
  });

  test("is the answer's message id alone where the Host does not", () => {
    expect(forkBoundaryAt(rows, 1, false)).toEqual({ boundaryMessageId: "reply-1" });
    expect(forkBoundaryAt(rows, 3, true)).toEqual({ boundaryMessageId: "reply-2" });
  });

  test("is nothing for an answer the Host cannot find, or a row that is not an answer", () => {
    expect(forkBoundaryAt(rows, 2, false)).toBeUndefined();
    expect(forkBoundaryAt(rows, 4, true)).toBeUndefined();
    expect(forkBoundaryAt(rows, 0, true)).toBeUndefined();
    expect(forkBoundaryAt(rows, 9, true)).toBeUndefined();
  });
});
