/**
 * The search the sidebar and the recently closed list share: every word of the query has to be
 * found somewhere in an entry, in its title or in what else is known about it, and entries rank
 * by where and how well the words were found.
 *
 * Text is compared folded: case and accents aside, and Hangul by its letters, so a syllable still
 * being typed finds the word it will become ("인글" finds "인그레스") and initial consonants alone
 * find a word ("ㅇㄱㄹㅅ"). A Korean word also finds itself written with different spacing.
 */

/** What a piece of an entry's text is; a word found in a title counts for more than one found in
 * a summary, and so on down. */
export type SearchRole = "title" | "alias" | "summary" | "place" | "detail" | "content";

export interface SearchField {
  role: SearchRole;
  text: string;
}

export interface SearchEntry<T> {
  item: T;
  /** The first `title` field is the name the entry shows. */
  fields: readonly SearchField[];
}

/** A stretch of a field's text, in UTF-16 units. */
export interface TextRange {
  start: number;
  end: number;
}

export interface SearchHit<T> {
  item: T;
  score: number;
  /** Where the query's words were found in each field, by field index. */
  ranges: readonly (readonly TextRange[])[];
  /** The field that shows why the entry was found, when its shown title alone does not. */
  evidence: number | null;
  /** How many of the query's words were not found in the entry; 0 for a full match. */
  missing: number;
}

const WEIGHT: Record<SearchRole, number> = {
  title: 1,
  alias: 0.8,
  summary: 0.5,
  place: 0.4,
  detail: 0.35,
  content: 0.25,
};

const LEADS = "ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ";
const VOWELS = [
  "ㅏ",
  "ㅐ",
  "ㅑ",
  "ㅒ",
  "ㅓ",
  "ㅔ",
  "ㅕ",
  "ㅖ",
  "ㅗ",
  "ㅗㅏ",
  "ㅗㅐ",
  "ㅗㅣ",
  "ㅛ",
  "ㅜ",
  "ㅜㅓ",
  "ㅜㅔ",
  "ㅜㅣ",
  "ㅠ",
  "ㅡ",
  "ㅡㅣ",
  "ㅣ",
];
const TAILS = [
  "",
  "ㄱ",
  "ㄲ",
  "ㄱㅅ",
  "ㄴ",
  "ㄴㅈ",
  "ㄴㅎ",
  "ㄷ",
  "ㄹ",
  "ㄹㄱ",
  "ㄹㅁ",
  "ㄹㅂ",
  "ㄹㅅ",
  "ㄹㅌ",
  "ㄹㅍ",
  "ㄹㅎ",
  "ㅁ",
  "ㅂ",
  "ㅂㅅ",
  "ㅅ",
  "ㅆ",
  "ㅇ",
  "ㅈ",
  "ㅊ",
  "ㅋ",
  "ㅌ",
  "ㅍ",
  "ㅎ",
];
/** Letters typed alone that a syllable holds as two. */
const COMPOUND: Record<string, string> = {
  ㄳ: "ㄱㅅ",
  ㄵ: "ㄴㅈ",
  ㄶ: "ㄴㅎ",
  ㄺ: "ㄹㄱ",
  ㄻ: "ㄹㅁ",
  ㄼ: "ㄹㅂ",
  ㄽ: "ㄹㅅ",
  ㄾ: "ㄹㅌ",
  ㄿ: "ㄹㅍ",
  ㅀ: "ㄹㅎ",
  ㅄ: "ㅂㅅ",
  ㅘ: "ㅗㅏ",
  ㅙ: "ㅗㅐ",
  ㅚ: "ㅗㅣ",
  ㅝ: "ㅜㅓ",
  ㅞ: "ㅜㅔ",
  ㅟ: "ㅜㅣ",
  ㅢ: "ㅡㅣ",
};

const isSyllable = (code: number) => code >= 0xac00 && code <= 0xd7a3;
const isSpace = (char: string) => /\s/u.test(char);
const isWordChar = (char: string) => /[\p{L}\p{N}]/u.test(char);
const hasHangul = (text: string) => /[ㄱ-ㆎ가-힣]/u.test(text);
const onlyLeads = (text: string) => /^[ㄱ-ㅎ]+$/u.test(text);

/** A character as the search compares it: a syllable as its letters, anything else without case
 * or accents. */
function foldChar(char: string): string {
  const code = char.codePointAt(0) ?? 0;
  if (isSyllable(code)) {
    const index = code - 0xac00;
    return (
      (LEADS[Math.floor(index / 588)] ?? "") +
      (VOWELS[Math.floor((index % 588) / 28)] ?? "") +
      (TAILS[index % 28] ?? "")
    );
  }
  // A letter typed alone stays as typed; normalizing would turn it into another code point.
  if (code >= 0x3131 && code <= 0x318e) return COMPOUND[char] ?? char;
  return char.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

/** A query word folded the same way as text. */
function foldTerm(term: string): string {
  let folded = "";
  for (const char of term) folded += foldChar(char);
  return folded;
}

/** A text folded for comparison, with each folded unit's place in the original. */
interface Folded {
  text: string;
  /** The original index each unit came from, and one past the original character's end. */
  from: number[];
  to: number[];
  /** Whether the unit begins an original character, where a match may begin. */
  opens: boolean[];
  /** Whether the unit begins a word. */
  word: boolean[];
}

interface FoldedField {
  role: SearchRole;
  plain: Folded;
  /** The same text without its spaces, for Korean written with other spacing. */
  joined: Folded | null;
  /** Each syllable as its initial consonant. */
  leads: Folded | null;
}

function fold(text: string, mode: "plain" | "joined" | "leads"): Folded {
  const folded: Folded = { text: "", from: [], to: [], opens: [], word: [] };
  let index = 0;
  let previous = "";
  for (const char of text) {
    const start = index;
    index += char.length;
    const space = isSpace(char);
    const wordStart =
      !space &&
      (previous === "" ||
        !isWordChar(previous) ||
        // camelCase and a digit after a letter begin a word too.
        (/\p{Lu}/u.test(char) && /\p{Ll}/u.test(previous)));
    previous = char;
    if (space && mode === "joined") continue;
    const code = char.codePointAt(0) ?? 0;
    const units =
      mode === "leads" && isSyllable(code)
        ? (LEADS[Math.floor((code - 0xac00) / 588)] ?? "")
        : foldChar(char);
    for (let unit = 0; unit < units.length; unit += 1) {
      folded.text += units[unit];
      folded.from.push(start);
      folded.to.push(index);
      folded.opens.push(unit === 0);
      folded.word.push(unit === 0 && wordStart);
    }
  }
  return folded;
}

function foldField(field: SearchField): FoldedField {
  const hangul = hasHangul(field.text);
  return {
    role: field.role,
    plain: fold(field.text, "plain"),
    joined: hangul && /\s/u.test(field.text) ? fold(field.text, "joined") : null,
    leads: hangul ? fold(field.text, "leads") : null,
  };
}

interface Found {
  quality: number;
  range: TextRange;
}

/** The best place `term` is found in `folded`, if any: at the text's start, then at a word's
 * start, then anywhere a character begins. */
function find(folded: Folded, term: string, factor: number): Found | null {
  let best: Found | null = null;
  let at = folded.text.indexOf(term);
  while (at >= 0) {
    if (folded.opens[at]) {
      const last = at + term.length - 1;
      const range = { start: folded.from[at] ?? 0, end: folded.to[last] ?? 0 };
      // A word that ends inside a character is one the user is still typing.
      const whole = last + 1 >= folded.text.length || folded.opens[last + 1];
      const quality = (at === 0 ? 1 : folded.word[at] ? 0.85 : 0.6) * (whole ? 1 : 0.95) * factor;
      if (!best || quality > best.quality) best = { quality, range };
      if (at === 0) break;
    }
    at = folded.text.indexOf(term, at + 1);
  }
  return best;
}

function findInField(field: FoldedField, term: string): Found | null {
  const direct = find(field.plain, term, 1);
  if (direct) return direct;
  if (field.joined && hasHangul(term)) {
    const joined = find(field.joined, term, 0.8);
    if (joined) return joined;
  }
  if (field.leads && term.length > 1 && onlyLeads(term)) return find(field.leads, term, 0.7);
  return null;
}

/** The query's words, folded. */
export function searchTerms(query: string): string[] {
  return [...new Set(query.trim().split(/\s+/u).filter(Boolean).map(foldTerm))].filter(Boolean);
}

function mergeRanges(ranges: TextRange[]): TextRange[] {
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const merged: TextRange[] = [];
  for (const range of sorted) {
    const last = merged.at(-1);
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
}

/**
 * Prepares `entries` for searching and returns the search over them. An empty query finds
 * nothing; a caller shows its own list then.
 *
 * The entries holding every word come first. After them come those holding at least half of the
 * words, the ones missing fewer first, since one word remembered differently should not hide an
 * entry the rest of the query describes. Within each, hits come best first, and entries that
 * score alike keep the order they were given in.
 */
export function createSearch<T>(
  entries: readonly SearchEntry<T>[],
): (query: string) => SearchHit<T>[] {
  const prepared = entries.map((entry) => ({ entry, fields: entry.fields.map(foldField) }));
  return (query) => {
    const terms = searchTerms(query);
    if (terms.length === 0) return [];
    const hits: (SearchHit<T> & { order: number })[] = [];
    prepared.forEach(({ entry, fields }, order) => {
      const ranges: TextRange[][] = fields.map(() => []);
      // What each field would add as the entry's evidence: the words found there and nowhere better.
      const evidence = fields.map(() => 0);
      let score = 0;
      let missing = 0;
      for (const term of terms) {
        let best = -1;
        let bestScore = 0;
        fields.forEach((field, index) => {
          const found = findInField(field, term);
          if (!found) return;
          ranges[index]?.push(found.range);
          const value = WEIGHT[field.role] * found.quality;
          if (value > bestScore) {
            best = index;
            bestScore = value;
          }
        });
        if (best < 0) {
          missing += 1;
          continue;
        }
        score += bestScore;
        evidence[best] = (evidence[best] ?? 0) + bestScore;
      }
      if (missing * 2 > terms.length) return;
      // The shown title and the place line carry their own marks; another field is shown only
      // when a word was found best there.
      let shown: number | null = null;
      fields.forEach((field, index) => {
        if (index === 0 || field.role === "place" || !evidence[index]) return;
        if (shown === null || (evidence[index] ?? 0) > (evidence[shown] ?? 0)) shown = index;
      });
      hits.push({
        item: entry.item,
        score: score / terms.length,
        ranges: ranges.map(mergeRanges),
        evidence: shown,
        missing,
        order,
      });
    });
    return hits.sort((a, b) => a.missing - b.missing || b.score - a.score || a.order - b.order);
  };
}

/**
 * The part of `text` around its first range, at most about `limit` characters, with the ranges
 * moved to match. Text cut away is marked with an ellipsis.
 */
export function excerpt(
  text: string,
  ranges: readonly TextRange[],
  limit = 96,
): { text: string; ranges: TextRange[] } {
  const flat = text.replace(/\s/gu, " ");
  const first = ranges[0];
  if (flat.length <= limit || !first) {
    const cut = flat.length > limit ? `${flat.slice(0, limit).trimEnd()}…` : flat;
    return {
      text: cut,
      ranges: ranges.filter((range) => range.end <= limit).map((r) => ({ ...r })),
    };
  }
  // Keep a little of what leads up to the first found word.
  let start = Math.max(0, first.start - Math.floor(limit / 4));
  if (start > 0) {
    const space = flat.indexOf(" ", start);
    if (space >= 0 && space < first.start) start = space + 1;
  }
  const end = Math.min(flat.length, start + limit);
  const lead = start > 0 ? "…" : "";
  const offset = lead.length - start;
  return {
    text: `${lead}${flat.slice(start, end).trimEnd()}${end < flat.length ? "…" : ""}`,
    ranges: ranges
      .filter((range) => range.start >= start && range.end <= end)
      .map((range) => ({ start: range.start + offset, end: range.end + offset })),
  };
}
