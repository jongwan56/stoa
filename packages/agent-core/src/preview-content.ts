import { parseDocument, stringify } from "yaml";

const previewDirectives = {
  "default-src": "'none'",
  "script-src": "'unsafe-inline' 'unsafe-eval' blob: data:",
  "style-src": "'unsafe-inline' data:",
  "img-src": "data: blob:",
  "font-src": "data:",
  "media-src": "data: blob:",
  "connect-src": "'none'",
  "form-action": "'none'",
  "base-uri": "'none'",
  "frame-src": "'none'",
  "object-src": "'none'",
};

const policy = Object.entries(previewDirectives)
  .map(([rule, allow]) => `${rule} ${allow}`)
  .join("; ");

export function withPreviewCsp(source: string): string {
  // Supply a prologue so the browser receives the policy in its head before reading the file.
  const html = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}">${html}`;
}

/** One key of a Markdown file's front matter and its value as the preview's table shows it. */
export type FrontMatterRow = { key: string; value: string };

/** A Markdown file split for its preview: the front matter's rows and the Markdown after it. */
export type FrontMatterSplit = { frontMatter: FrontMatterRow[]; body: string };

const scalarTypes = new Set(["string", "number", "boolean"]);
const isScalar = (value: unknown) => value === null || scalarTypes.has(typeof value);

/** A scalar as written, a list of scalars joined by commas, anything else as YAML. */
function shown(value: unknown): string {
  if (isScalar(value)) return String(value);
  if (Array.isArray(value) && value.every(isScalar)) return value.map(String).join(", ");
  return stringify(value).trim();
}

/**
 * Splits off the YAML front matter a Markdown file opens with (between `---` lines, after an
 * optional byte order mark). A file without a closed block, or whose block is not a YAML mapping
 * that reads without errors and within 100 aliases, keeps its whole text as the body.
 */
export function splitFrontMatter(source: string): FrontMatterSplit {
  const whole: FrontMatterSplit = { frontMatter: [], body: source };
  const opening = /^\uFEFF?---[ \t]*\r?\n/.exec(source);
  if (!opening) return whole;
  const after = source.slice(opening[0].length);
  const closing = /\r?\n---[ \t]*(?:\r?\n|$)/.exec(after);
  if (!closing) return whole;
  try {
    const parsed = parseDocument(after.slice(0, closing.index), { schema: "core" });
    if (parsed.errors.length > 0) return whole;
    const data: unknown = parsed.toJS({ maxAliasCount: 100 });
    if (typeof data !== "object" || data === null || Array.isArray(data)) return whole;
    return {
      frontMatter: Object.entries(data).map(([key, value]) => ({ key, value: shown(value) })),
      body: after.slice(closing.index + closing[0].length),
    };
  } catch {
    return whole;
  }
}
