/**
 * Ranking choices against what the reader typed, for the Pane's pickers and suggestion lists. Each
 * word of the query has to be found in one of a choice's fields, and how it was found ranks it:
 * the whole field, a whole word, the field's start, a word's start, inside a word, its letters in
 * order within one word, or, where typos are allowed, a word one or two edits away. A better way
 * of finding comes first, then an earlier place, then letters closer together.
 */

/** How well a query was found: the way (`how`, lower is better), where, and how spread out. */
export interface Rank {
  how: number;
  at: number;
  spread?: number;
}

/** A stretch of a field the query matched: `length` characters from `start`. */
export interface TextSpan {
  start: number;
  length: number;
}

export interface RankOptions {
  /** Also finds a word written with a typo (for words of four letters or more). */
  typoTolerant?: boolean;
}

/** The ways a word is found, best first. */
const Found = {
  field: 0,
  word: 1,
  fieldStart: 2,
  wordStart: 3,
  inside: 4,
  inOrder: 5,
  typo: 6,
} as const;

/** The query's words, lowercased. */
export function queryWords(query: string): string[] {
  return query.toLowerCase().match(/\S+/g) ?? [];
}

export function compareRanks(a: Rank, b: Rank): number {
  return a.how - b.how || a.at - b.at || (a.spread ?? 0) - (b.spread ?? 0);
}

/** Whether the character at `index` of lowercased `text` is a letter or digit of a word. */
function wordCharAt(text: string, index: number): boolean {
  const char = text[index];
  return char !== undefined && ((char >= "a" && char <= "z") || (char >= "0" && char <= "9"));
}

/** `word` as it appears in `text`: the best of its appearances, a whole word before any other. */
function appearance(word: string, text: string): Rank | null {
  let found: Rank | null = null;
  for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + 1)) {
    const starts = !wordCharAt(text, at - 1);
    if (starts && !wordCharAt(text, at + word.length)) return { how: Found.word, at };
    const how = at === 0 ? Found.fieldStart : starts ? Found.wordStart : Found.inside;
    if (found === null || how < found.how) found = { how, at };
  }
  return found;
}

/** `word`'s letters in order within one word of `text`, the first such word. */
function inOrder(word: string, text: string): Rank | null {
  for (const part of text.matchAll(/\S+/gu)) {
    const letters = part[0];
    let first = -1;
    let last = -1;
    for (let index = 0; index < word.length; index++) {
      last = letters.indexOf(word.charAt(index), last + 1);
      if (last === -1) break;
      if (first === -1) first = last;
    }
    if (last !== -1)
      return { how: Found.inOrder, at: part.index + first, spread: last - first + 1 };
  }
  return null;
}

/** How many edits a word may be off by: none under four letters, two over seven. */
function typoLimit(word: string): { edits: number; swapsOnly: boolean } | null {
  if (word.length < 4) return null;
  return { edits: word.length > 7 ? 2 : 1, swapsOnly: word.length === 4 };
}

/** Whether `a` becomes `b` by swapping one pair of neighbouring letters. */
function oneSwapApart(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let same = 0;
  while (same < a.length && a[same] === b[same]) same++;
  return (
    same + 1 < a.length &&
    a[same] === b[same + 1] &&
    a[same + 1] === b[same] &&
    a.slice(same + 2) === b.slice(same + 2)
  );
}

/**
 * The edits (insertions, deletions, changes and swaps of neighbours) that turn `a` into `b`, or
 * `limit + 1` as soon as it is clear there are more than `limit`.
 */
function editsBetween(a: string, b: string, limit: number): number {
  const over = limit + 1;
  if (Math.abs(a.length - b.length) > limit) return over;
  // Three rows of the edit table: two back, one back, and the one being filled.
  let twoBack: number[] = [];
  let oneBack = Array.from({ length: b.length + 1 }, (_, column) => column);
  for (let row = 1; row <= a.length; row++) {
    const filling = [row];
    for (let column = 1; column <= b.length; column++) {
      const changed = a[row - 1] === b[column - 1] ? 0 : 1;
      let edits = Math.min(
        (filling[column - 1] ?? over) + 1,
        (oneBack[column] ?? over) + 1,
        (oneBack[column - 1] ?? over) + changed,
      );
      const swapped =
        row > 1 && column > 1 && a[row - 1] === b[column - 2] && a[row - 2] === b[column - 1];
      if (swapped) edits = Math.min(edits, (twoBack[column - 2] ?? over) + 1);
      filling.push(edits);
    }
    if (Math.min(...filling) > limit) return over;
    twoBack = oneBack;
    oneBack = filling;
  }
  return oneBack[b.length] ?? over;
}

/** The first word of `text` that `word` is within its typo limit of, whole or as a prefix. */
function withTypo(word: string, text: string): Rank | null {
  const limit = typoLimit(word);
  if (!limit || word.length <= limit.edits) return null;
  for (const part of text.matchAll(/[a-z0-9]+/g)) {
    const candidate = part[0];
    let fewest = limit.edits + 1;
    for (const length of new Set([candidate.length, word.length, word.length + limit.edits])) {
      const prefix = candidate.slice(0, length);
      const edits = limit.swapsOnly
        ? oneSwapApart(word, prefix)
          ? 1
          : limit.edits + 1
        : editsBetween(word, prefix, limit.edits);
      fewest = Math.min(fewest, edits);
    }
    if (fewest <= limit.edits) return { how: Found.typo, at: part.index, spread: fewest };
  }
  return null;
}

/** Ranks lowercased `word` in lowercased `field`; null when it is not found. */
function rankLowercased(word: string, field: string, options: RankOptions): Rank | null {
  if (!word || word === field) return { how: Found.field, at: 0 };
  return (
    appearance(word, field) ??
    inOrder(word, field) ??
    (options.typoTolerant ? withTypo(word, field) : null)
  );
}

/** Ranks one query word in `field`, ignoring case; null when it is not found. */
export function rankText(word: string, field: string, options: RankOptions = {}): Rank | null {
  return rankLowercased(word.toLowerCase(), field.toLowerCase(), options);
}

/** The characters of `field` that query word `word` matched, found with `rank`. */
export function matchedSpans(word: string, field: string, rank: Rank): TextSpan[] {
  if (!word) return [];
  const lower = field.toLowerCase();
  const letters = word.toLowerCase();
  switch (rank.how) {
    case Found.field:
      return [{ start: 0, length: field.length }];
    case Found.typo: {
      let end = rank.at;
      while (wordCharAt(lower, end)) end++;
      return [{ start: rank.at, length: Math.max(1, end - rank.at) }];
    }
    case Found.inOrder: {
      const spans: TextSpan[] = [];
      let from = rank.at;
      for (let index = 0; index < letters.length; index++) {
        const at = lower.indexOf(letters.charAt(index), from);
        if (at === -1) break;
        const last = spans.at(-1);
        if (last && last.start + last.length === at) last.length++;
        else spans.push({ start: at, length: 1 });
        from = at + 1;
      }
      return spans;
    }
    default:
      return [{ start: rank.at, length: letters.length }];
  }
}

/**
 * Ranks `query` against a choice's `fields`: each of its words in the field that has it best, the
 * words' ranks added up. Null when a word is in none of them.
 */
export function rankFields(
  query: string,
  fields: readonly string[],
  options: RankOptions = {},
): Rank | null {
  const lowered = fields.map((field) => field.toLowerCase());
  const total = { how: 0, at: 0, spread: 0 };
  for (const word of queryWords(query)) {
    let best: Rank | null = null;
    for (const field of lowered) {
      const rank = rankLowercased(word, field, options);
      if (rank && (best === null || compareRanks(rank, best) < 0)) best = rank;
    }
    if (best === null) return null;
    total.how += best.how;
    total.at += best.at;
    total.spread += best.spread ?? word.length;
  }
  return total;
}
