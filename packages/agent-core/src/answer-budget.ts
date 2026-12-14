/**
 * How much of a very long answer the conversation draws. Past `ANSWER_DRAW_LIMIT` UTF-16 units it
 * draws the start, cut between graphemes, and says how large the whole answer is.
 */
import { canPace, graphemeStart } from "./text-reveal";

export const ANSWER_DRAW_LIMIT = 32_000;

/** The size of `text` in UTF-8 bytes; half of a surrogate pair counts as the replacement it encodes to. */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (const character of text) {
    const point = character.codePointAt(0) ?? 0;
    bytes += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/** What of the answer `text` the conversation draws, and whether that is only its start. */
export function answerToDraw(text: string): { text: string; capped: boolean } {
  if (text.length <= ANSWER_DRAW_LIMIT) return { text, capped: false };
  let end = ANSWER_DRAW_LIMIT;
  if (canPace()) end = graphemeStart(text, end);
  else if (text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end -= 1;
  return { text: text.slice(0, end), capped: true };
}
