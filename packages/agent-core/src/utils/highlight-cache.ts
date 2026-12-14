import {
  getLanguageForFile,
  type HighlightToken,
  highlightCode,
  isLanguageSupported,
  type SyntaxLanguage,
} from "@stoa/agent-core/highlight";

export const MAX_HIGHLIGHT_CHARS = 100_000;
export type KeyedToken = { key: string; token: HighlightToken };
export type KeyedLine = { key: string; tokens: KeyedToken[] };

const maxDocuments = 200;
const documents = new Map<string, HighlightToken[][]>();
const lineKeys = new WeakMap<HighlightToken[][], KeyedLine[]>();

function remember(key: string, tokens: HighlightToken[][]) {
  documents.delete(key);
  documents.set(key, tokens);
  if (documents.size > maxDocuments) {
    const leastRecent = documents.keys().next();
    if (!leastRecent.done) documents.delete(leastRecent.value);
  }
  return tokens;
}

export function tokenizeToLines(
  source: string,
  suffix: string | null,
  availableGrammar?: SyntaxLanguage | null,
  retention: "shared" | "transient" = "shared",
) {
  if (!suffix || source.length > MAX_HIGHLIGHT_CHARS) return null;
  const filename = `source.${suffix}`;
  const key = `${suffix.length}:${suffix}${source}`;
  const existing = documents.get(key);
  if (existing) return remember(key, existing);

  if (isLanguageSupported(filename) && !(availableGrammar ?? getLanguageForFile(filename))) {
    // The first paint stays readable while the grammar chunk loads.
    return source.split("\n").map((text): HighlightToken[] => [{ text, style: null }]);
  }
  try {
    const lines = highlightCode(source, filename);
    return retention === "shared" ? remember(key, lines) : lines;
  } catch {
    return null;
  }
}

export function highlightToKeyedLines(
  source: string,
  suffix: string | null,
  grammar?: SyntaxLanguage | null,
) {
  const lines = tokenizeToLines(source, suffix, grammar);
  if (!lines) return null;
  const previous = lineKeys.get(lines);
  if (previous) return previous;

  const keyed = lines.map(
    (fragments, line): KeyedLine => ({
      key: `line-${line}`,
      tokens: fragments.map((token, column) => ({ token, key: `${line}-${column}` })),
    }),
  );
  lineKeys.set(lines, keyed);
  return keyed;
}

export function extensionFromPath(path: string | null | undefined) {
  if (!path) return null;
  const file = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1;
  const dot = path.lastIndexOf(".");
  return dot > file && dot + 1 < path.length ? path.substring(dot + 1).toLowerCase() : null;
}
