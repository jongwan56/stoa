import { ANSWER_DRAW_LIMIT, answerToDraw, utf8Length } from "@stoa/agent-core/answer-budget";
import { expect, test } from "vitest";

test("an answer within the limit draws whole", () => {
  const text = "a".repeat(ANSWER_DRAW_LIMIT);
  expect(answerToDraw(text)).toEqual({ text, capped: false });
});

test("a longer answer draws its start, never cutting a grapheme", () => {
  const start = "a".repeat(ANSWER_DRAW_LIMIT - 1);
  expect(answerToDraw(`${start}🧭 and more`)).toEqual({ text: start, capped: true });
  expect(answerToDraw(`${start}é and more`)).toEqual({ text: start, capped: true });
  expect(answerToDraw(`${start}ab`).text).toBe(`${start}a`);
});

test("an answer's size counts UTF-8 bytes", () => {
  expect(utf8Length("aé가🧭")).toBe(1 + 2 + 3 + 4);
  expect(utf8Length(String.fromCharCode(0xd83e))).toBe(3);
});
