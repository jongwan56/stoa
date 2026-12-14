export interface DiffLine {
  key: number;
  kind: "add" | "remove" | "context" | "hunk" | "meta";
  old: number | null;
  next: number | null;
  text: string;
}
export function diffLines(text: string): DiffLine[] {
  let old = 0;
  let next = 0;
  let inHunk = false;
  return text.split("\n").map((line, key) => {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      old = Number(hunk[1]);
      next = Number(hunk[2]);
      inHunk = true;
      return { key, kind: "hunk", old: null, next: null, text: line };
    }
    if (line.startsWith("diff --git")) inHunk = false;
    if (inHunk && line.startsWith("+"))
      return { key, kind: "add", old: null, next: next++, text: line.slice(1) };
    if (inHunk && line.startsWith("-"))
      return { key, kind: "remove", old: old++, next: null, text: line.slice(1) };
    if (inHunk && line.startsWith(" "))
      return { key, kind: "context", old: old++, next: next++, text: line.slice(1) };
    return { key, kind: "meta", old: null, next: null, text: line };
  });
}
