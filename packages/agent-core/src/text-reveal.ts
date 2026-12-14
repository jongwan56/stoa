/**
 * Pacing streamed text. What arrived since the last frame shows over the next frames, so a burst
 * from the Host reads as a steady flow: each frame shows a share of what is still hidden, in
 * proportion to the time since the last one, and the hidden part drains within `CATCH_UP_MS`
 * whatever its size. Frames come at most 60 times a second, and a cut never splits a grapheme.
 */

/** Frame rate while following a streaming answer. */
export const ANSWER_FPS = 20;

/** How long text that arrived at once takes to show. */
export const CATCH_UP_MS = 150;

/** A frame longer than this counts as this long, so a tab coming back does not jump. */
const LONGEST_FRAME_MS = 250;

/** Streamed text and how much of it (in UTF-16 units) shows. */
export interface Reveal {
  readonly text: string;
  readonly shown: number;
}

const graphemes =
  "Segmenter" in Intl ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;

/** Whether this runtime can cut text at graphemes, which pacing needs. */
export const canPace = () => graphemes !== null;

/** How many of `hidden` units a frame `elapsedMs` long shows: at least one, at most all. */
export function revealStep(hidden: number, elapsedMs: number): number {
  if (hidden <= 0 || elapsedMs <= 0) return 0;
  const share = Math.min(elapsedMs, LONGEST_FRAME_MS) / CATCH_UP_MS;
  return Math.min(hidden, Math.ceil(hidden * share));
}

/** The start of the grapheme `index` falls in, so that a cut there splits none. */
export function graphemeStart(text: string, index: number): number {
  const at = Math.trunc(index) || 0;
  if (at <= 0) return 0;
  if (at >= text.length) return text.length;
  if (!graphemes) return 0;
  const before = text.charCodeAt(at - 1);
  const after = text.charCodeAt(at);
  // Between two ASCII characters is always a boundary, except inside a CRLF.
  if (before < 0x80 && after < 0x80) return before === 0x0d && after === 0x0a ? at - 1 : at;
  return graphemes.segment(text).containing(at)?.index ?? 0;
}

/**
 * The frame the clock `now` makes after the frame at `last` (none yet: null): how long it is and
 * when on the frame grid it falls; null while too little time has passed.
 */
export function nextFrame(
  last: number | null,
  now: number,
  fps: typeof ANSWER_FPS | 60 = 60,
): { elapsedMs: number; at: number } | null {
  const frameMs = 1000 / fps;
  const elapsedMs = last === null ? frameMs : now - last;
  if (elapsedMs < frameMs) return null;
  return { elapsedMs, at: now - (elapsedMs % frameMs) };
}

/** `text` shown whole. */
export const revealAll = (text: string): Reveal => ({ text, shown: text.length });

/** `reveal` with its text now `text`: what showed stays shown, as far as the new text goes. */
export function retarget(reveal: Reveal, text: string): Reveal {
  if (text === reveal.text) return reveal;
  return { text, shown: Math.min(reveal.shown, text.length) };
}

/** `reveal` after a frame `elapsedMs` long. */
export function advance(reveal: Reveal, elapsedMs: number): Reveal {
  const step = revealStep(reveal.text.length - reveal.shown, elapsedMs);
  return step ? { text: reveal.text, shown: reveal.shown + step } : reveal;
}

export const isRevealed = (reveal: Reveal) => reveal.shown >= reveal.text.length;

const isHighSurrogate = (unit: number) => unit >= 0xd800 && unit <= 0xdbff;
const isRegionalIndicator = (point: number | undefined) =>
  point !== undefined && point >= 0x1f1e6 && point <= 0x1f1ff;

/**
 * Where text still streaming may end on screen: before a trailing joiner or half a surrogate pair,
 * and before a flag's first letter that waits for its second.
 */
function streamedEnd(text: string): number {
  const end = text.length;
  if (end === 0) return 0;
  const last = text.charCodeAt(end - 1);
  if (last === 0x200d || isHighSurrogate(last)) return end - 1;
  let indicators = 0;
  while (isRegionalIndicator(text.codePointAt(end - 2 * (indicators + 1)))) indicators++;
  return indicators % 2 ? end - 2 : end;
}

/** The text `reveal` shows; `streaming` holds back a fragment more text may complete. */
export function shownText(reveal: Reveal, streaming = false): string {
  const { text, shown } = reveal;
  if (shown < text.length) return text.slice(0, graphemeStart(text, shown));
  return streaming ? text.slice(0, streamedEnd(text)) : text;
}
