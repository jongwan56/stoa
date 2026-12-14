import { type HighlightToken, isLanguageSupported } from "@stoa/agent-core/highlight";
import { extensionFromPath, tokenizeToLines } from "@stoa/agent-core/utils/highlight-cache";
import { diffArrays } from "diff";

/**
 * The rows a tool call's edit is drawn as. An agent reports an edit either as the text before and
 * after it or as a patch; both become rows of lines kept, removed and added, and markers (a patch's
 * hunk headers, and the file headers of a patch that spans several files).
 */
export type DiffRowKind = "kept" | "removed" | "added" | "marker";

export interface DiffRow {
  kind: DiffRowKind;
  /** The sign the row's line starts with in a patch: `-`, `+` or a space; empty for markers. */
  sign: string;
  /** The line after its sign. */
  text: string;
  /**
   * For a line rewritten in place (a removed line directly followed by its replacement), the runs
   * of `text` that stayed and that the edit changed.
   */
  words?: readonly { text: string; changed: boolean }[];
  /** The line's syntax colors, once its file's grammar has colored it. */
  colors?: readonly HighlightToken[];
}

const signs: Record<DiffRowKind, string> = { kept: " ", removed: "-", added: "+", marker: "" };

function splitLines(text: string | null | undefined): string[] {
  return text ? text.replaceAll("\r\n", "\n").split("\n") : [];
}

/** Words and the runs between them, the units a rewritten line is compared in. */
const wordsOf = (line: string) => line.match(/\w+|\W+/gu) ?? [];

/** Marks the runs that differ between a removed line and the added line that replaced it. */
function compareWords(removed: DiffRow, added: DiffRow): void {
  const changes = diffArrays(wordsOf(removed.text), wordsOf(added.text), { timeout: 12 });
  if (!changes) return;
  const before: { text: string; changed: boolean }[] = [];
  const after: { text: string; changed: boolean }[] = [];
  for (const change of changes) {
    const text = change.value.join("");
    if (!change.added) before.push({ text, changed: Boolean(change.removed) });
    if (!change.removed) after.push({ text, changed: Boolean(change.added) });
  }
  removed.words = before;
  added.words = after;
}

/** The rows of an edit reported as the text before and after it. */
export function diffTexts(before: string, after: string): DiffRow[] {
  const old = splitLines(before);
  const next = splitLines(after);
  const changes = diffArrays(old, next, { timeout: 40 }) ?? [
    { value: old, removed: true, added: false, count: old.length },
    { value: next, removed: false, added: true, count: next.length },
  ];
  const rows: DiffRow[] = [];
  for (const change of changes) {
    const kind: DiffRowKind = change.added ? "added" : change.removed ? "removed" : "kept";
    for (const text of change.value) rows.push({ kind, sign: signs[kind], text });
  }
  rows.forEach((row, index) => {
    const previous = rows[index - 1];
    if (row.kind === "added" && previous?.kind === "removed") compareWords(previous, row);
  });
  return rows;
}

/**
 * The rows of an edit reported as a unified patch. Lines before a patch's first hunk that only
 * repeat the file's name and index are left out, and so are its `diff --git` lines unless the
 * patch spans several files; a rename's `rename from` and `rename to` lines stay as markers.
 */
export function readPatch(patch: string | null | undefined): DiffRow[] {
  const lines = splitLines(patch);
  // A patch ends its last line with a newline; that ending is not a line of the file.
  if (lines.at(-1) === "") lines.pop();
  const files = lines.filter((line) => line.startsWith("diff --git ")).length;
  const rows: DiffRow[] = [];
  const marker = (text: string) => rows.push({ kind: "marker", sign: "", text });
  let inHunk = false;
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      if (files > 1) marker(line);
    } else if (line.startsWith("@@")) {
      inHunk = true;
      marker(line);
    } else if (line.startsWith("\\ No newline") || (!inHunk && /^rename (from|to) /.test(line))) {
      marker(line);
    } else if (!inHunk && /^(index |--- |\+\+\+ |---\t|\+\+\+\t)/.test(line)) {
      // The file header repeats what the row above already names.
    } else {
      const sign = line.charAt(0);
      const kind: DiffRowKind = sign === "+" ? "added" : sign === "-" ? "removed" : "kept";
      const signed = kind !== "kept" || sign === " ";
      rows.push({ kind, sign: signed ? sign : "", text: signed ? line.slice(1) : line });
    }
  }
  return rows;
}

/** Colors one side of the edit (the file before it, or after it) and gives each row its line. */
function colorSide(
  rows: DiffRow[],
  colored: DiffRow[],
  side: "removed" | "added",
  language: string,
): void {
  const members: number[] = [];
  rows.forEach((row, index) => {
    if (row.kind === side || row.kind === "kept") members.push(index);
  });
  if (!members.length) return;
  const lines = tokenizeToLines(members.map((index) => rows[index]?.text).join("\n"), language);
  if (!lines) return;
  members.forEach((index, line) => {
    const row = rows[index];
    const colors = lines[line];
    // A kept line takes its colors from the file after the edit.
    if (row && colors && (row.kind === side || side === "added"))
      colored[index] = { ...row, colors };
  });
}

/**
 * The rows with the syntax colors of the file at `path`, each side colored as the whole file it
 * belongs to so constructs that span lines color correctly. Rows of a file with no known grammar
 * come back as they were.
 */
export function colorDiff(rows: DiffRow[], path: string | null | undefined): DiffRow[] {
  const language = extensionFromPath(path);
  if (!rows.length || !language || !isLanguageSupported(`source.${language}`)) return rows;
  const colored = rows.slice();
  colorSide(rows, colored, "removed", language);
  colorSide(rows, colored, "added", language);
  return colored;
}
