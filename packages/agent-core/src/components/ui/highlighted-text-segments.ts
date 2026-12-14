import {
  matchedSpans,
  queryWords,
  type RankOptions,
  rankText,
  type TextSpan,
} from "@stoa/agent-core/text-search";

export type HighlightSegment = { start: number; text: string; marked: boolean };

export function toHighlightSegments(text: string, ranges: readonly TextSpan[]): HighlightSegment[] {
  const output: HighlightSegment[] = [];
  let written = 0;
  const append = (end: number, marked: boolean) => {
    if (end <= written) return;
    output.push({ start: written, text: text.substring(written, end), marked });
    written = end;
  };
  for (const span of ranges) {
    if (!Number.isSafeInteger(span.start) || !Number.isSafeInteger(span.length)) continue;
    const limit = Math.min(text.length, span.start + span.length);
    if (limit <= Math.max(written, span.start)) continue;
    append(span.start, false);
    append(limit, true);
  }
  append(text.length, false);
  return output;
}

export function findHighlightRanges(
  query: string,
  field: string,
  options: RankOptions = {},
): TextSpan[] {
  const spans: TextSpan[] = [];
  for (const word of new Set(queryWords(query))) {
    const rank = rankText(word, field, options);
    if (rank) spans.push(...matchedSpans(word, field, rank));
  }
  spans.sort((left, right) => left.start - right.start);

  const result: TextSpan[] = [];
  for (const { start, length } of spans) {
    const current = result.at(-1);
    if (current && start <= current.start + current.length) {
      current.length = Math.max(current.length, start + length - current.start);
    } else {
      result.push({ start, length });
    }
  }
  return result;
}
