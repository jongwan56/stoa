import { isAbsolutePath, isHomePath } from "@stoa/agent-core/local-file-path";
import { ASSISTANT_FILE_EXTENSIONS } from "@stoa/agent-core/source-file-types";

export interface InlinePathTarget {
  raw: string;
  path: string;
  lineStart?: number;
  lineEnd?: number;
}

export interface AssistantHrefParseOptions {
  workspaceRoot?: string;
  relativePathBase?: string;
  explicitLink?: boolean;
  decodeHref?: boolean;
}

export type AssistantFileLinkClassification =
  | { kind: "external"; raw: string }
  | { kind: "directFile" | "ambiguousFileCandidate"; target: InlinePathTarget };

export interface NormalizedInlinePathTarget {
  directory: string;
  file?: string;
}

type Lines = Pick<InlinePathTarget, "lineStart" | "lineEnd">;
type PathParts = { path: string; lines: Lines };
type LineDigits = [start: string, end?: string];
type MarkedPath = { address: string; coordinates: LineDigits };
const decimal = /^[0-9]+$/;
const drive = /^[A-Z]:[\\/]/i;
const driveOnly = /^[A-Z]:$/i;
const scheme = /^[a-z][a-z0-9+.-]*:/i;

function decode(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

function tidy(raw: string | undefined) {
  return (
    raw
      ?.trim()
      .replace(/^['"`]/, "")
      .replace(/['"`]$/, "")
      .replaceAll("\\", "/") || null
  );
}

function rootPath(raw: string | undefined) {
  return tidy(raw)?.replace(/\/{2,}/g, "/") ?? null;
}

function lines(first?: string, last?: string): Lines | null {
  const lineStart = first ? Number.parseInt(first, 10) : undefined;
  const lineEnd = last ? Number.parseInt(last, 10) : undefined;
  if (lineStart !== undefined && (!Number.isFinite(lineStart) || lineStart < 1)) return null;
  if (lineEnd !== undefined && (!Number.isFinite(lineEnd) || lineEnd < (lineStart ?? 1)))
    return null;
  return { lineStart, lineEnd };
}

function splitHash(value: string): [string, string] {
  const hash = value.indexOf("#");
  return hash < 0 ? [value, ""] : [value.slice(0, hash), value.slice(hash + 1)];
}

/** Columns must be written as decimal digits when present; the file Pane uses only the line. */
function lineDigits(value: string, columnSeparator?: ":" | "," | "c") {
  const parts = columnSeparator ? value.split(columnSeparator, 3) : [value];
  const [line, column] = parts;
  if (!line || parts.length > 2 || !decimal.test(line)) return null;
  return column === undefined || decimal.test(column) ? line : null;
}

function rangeDigits(
  value: string,
  columnSeparator?: ":" | "," | "c",
  endPrefix?: "l",
): LineDigits | null {
  const parts = value.split("-", 3);
  const [first, last] = parts;
  if (!first || parts.length > 2) return null;
  const start = lineDigits(first, columnSeparator);
  if (!start) return null;
  if (last === undefined) return [start];
  const end = lineDigits(
    endPrefix && last.startsWith(endPrefix) ? last.slice(1) : last,
    columnSeparator,
  );
  return end ? [start, end] : null;
}

function hashLines(hash: string) {
  const fragment = hash.toLowerCase();
  const coordinates = fragment.startsWith("l") ? rangeDigits(fragment.slice(1), "c", "l") : null;
  return coordinates ? lines(...coordinates) : lines();
}

function colonPath(token: string): MarkedPath | null {
  let match: MarkedPath | null = null;
  let delimiter = token.lastIndexOf(":");
  // Only the separator after the path and the two optional column separators can be in play.
  // Prefer the first valid boundary so `file:14:7` means line 14, column 7.
  for (let examined = 0; examined < 3 && delimiter > 0; examined++) {
    const coordinates = rangeDigits(token.slice(delimiter + 1), ":");
    if (coordinates) match = { address: token.slice(0, delimiter), coordinates };
    delimiter = token.lastIndexOf(":", delimiter - 1);
  }
  return match;
}

function markedPath(token: string): MarkedPath | null {
  const colon = colonPath(token);
  if (colon) return colon;

  if (token.endsWith(")")) {
    const opening = token.lastIndexOf("(");
    const coordinates = opening > 0 ? rangeDigits(token.slice(opening + 1, -1), ",") : null;
    return coordinates ? { address: token.slice(0, opening), coordinates } : null;
  }

  for (const label of token.matchAll(/\slines?\s+(?=[0-9])/gi)) {
    const coordinates = rangeDigits(token.slice(label.index + label[0].length));
    if (coordinates) return { address: token.slice(0, label.index).trimEnd(), coordinates };
  }
  return null;
}

export function parseInlinePathToken(value: string): InlinePathTarget | null {
  const raw = value ?? "";
  const match = markedPath(raw.trim());
  if (!match || /[\r\n\u2028\u2029]/.test(match.address) || match.address.includes("://"))
    return null;
  const path = tidy(match.address);
  const position = lines(...match.coordinates);
  return path && position ? { raw, path, ...position } : null;
}

export function parseFileProtocolUrl(value: string): InlinePathTarget | null {
  const token = value?.trim();
  if (!token || !/^file:/i.test(token.replace(/[\t\r\n]/g, ""))) return null;
  try {
    const url = new URL(token);
    const path = decode(url.pathname).replaceAll("\\", "/");
    const position = hashLines(url.hash.slice(1));
    if (url.protocol !== "file:" || !path || !position) return null;
    return { raw: value, path: /^\/[a-z]:\//i.test(path) ? path.slice(1) : path, ...position };
  } catch {
    return null;
  }
}

function external(value: string, inline: InlinePathTarget | null) {
  return value.includes("://")
    ? !/^file:\/\//i.test(value)
    : !inline && scheme.test(value) && !drive.test(value);
}

function fileName(value: string) {
  if (value.startsWith(".") && value.length > 1) return true;
  const dot = value.lastIndexOf(".");
  return dot >= 0 && ASSISTANT_FILE_EXTENSIONS.has(value.slice(dot + 1).toLowerCase());
}

function plausiblePath(raw: string) {
  const value = tidy(raw);
  if (!value) return false;
  if (isAbsolutePath(value) || /^(?:\.{1,2}|~)\//.test(value)) return true;
  const parts = value.split("/").filter(Boolean);
  const first = parts[0];
  if (!first) return false;
  return (
    (parts.length === 1 || !/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(first)) &&
    fileName(parts.at(-1) ?? "")
  );
}

function relativeParts(value: string, options: AssistantHrefParseOptions): PathParts | null {
  const token = tidy(value);
  if (!token || token.includes("?")) return null;
  const [address, hash] = splitHash(token);
  const position = hashLines(hash);
  if (!position) return null;
  const inline = parseInlinePathToken(address);
  if (!address || (!inline && address.includes(":"))) return null;
  const path = options.decodeHref ? decode(inline?.path ?? address) : (inline?.path ?? address);
  const candidate = inline ? path : (parseInlinePathToken(path)?.path ?? path);
  if (!options.explicitLink && !plausiblePath(candidate)) return null;
  return {
    path,
    lines: inline ? { lineStart: inline.lineStart, lineEnd: inline.lineEnd } : position,
  };
}

function addToDirectory(relative: string, base: string, restrictToBase: boolean) {
  const prefix = base.startsWith("/") ? "/" : "";
  const parts = restrictToBase ? [] : base.split("/").filter(Boolean);
  for (const part of relative.split("/")) {
    if (!part || part === ".") continue;
    if (part !== "..") {
      parts.push(part);
      continue;
    }
    const last = parts.at(-1);
    if (restrictToBase) {
      if (!parts.length) return null;
      parts.pop();
    } else if (last && last !== "~" && last !== ".." && !driveOnly.test(last)) {
      parts.pop();
    } else if (!prefix && !driveOnly.test(last ?? "")) {
      parts.push("..");
    }
  }
  const tail = parts.join("/");
  if (restrictToBase) {
    const root = base.replace(/\/+$/, "") || "/";
    return tail ? `${root === "/" ? "" : root}/${tail}` : root;
  }
  const result = prefix + tail;
  return driveOnly.test(result) ? `${result}/` : result;
}

function relativeTarget(parts: PathParts | null, raw: string, options: AssistantHrefParseOptions) {
  if (!parts || isAbsolutePath(parts.path)) return null;
  if (/^~(?:$|[\\/])/.test(parts.path)) return { raw, ...parts.lines, path: parts.path };
  const document = options.explicitLink && rootPath(options.relativePathBase);
  const workspace = rootPath(options.workspaceRoot);
  const path = document
    ? addToDirectory(parts.path, document, false)
    : workspace && addToDirectory(tidy(parts.path) ?? "", workspace, true);
  return path !== null && (path !== "" || Boolean(document)) ? { raw, ...parts.lines, path } : null;
}

function absoluteTarget(raw: string, value: string, options: AssistantHrefParseOptions) {
  if (!isAbsolutePath(value)) return null;
  let [address, hash] = splitHash(value);
  if (options.decodeHref) {
    try {
      const url = new URL(value, "https://stoa.invalid");
      address = decode(url.pathname);
      hash = url.hash.slice(1);
    } catch {
      return null;
    }
  }
  const path = tidy(address);
  const position = hashLines(hash);
  return path && position && isAbsolutePath(path) ? { raw, path, ...position } : null;
}

function candidate(
  raw: string,
  token: string,
  inline: InlinePathTarget | null,
  options: AssistantHrefParseOptions,
) {
  const file = parseFileProtocolUrl(raw);
  if (file) return { target: file, relative: null };
  if (external(token, inline)) return null;

  if (inline) {
    const path = tidy(options.decodeHref ? decode(inline.path) : inline.path);
    if (path && isAbsolutePath(path)) return { target: { ...inline, path }, relative: null };
  }

  const windows = /^([A-Za-z]:[\\/][^?#]*)(#[^?]+)?$/.exec(token);
  if (windows?.[1]) {
    const path = tidy(options.decodeHref ? decode(windows[1]) : windows[1]);
    const position = hashLines(windows[2]?.slice(1) ?? "");
    if (path && position) return { target: { raw, path, ...position }, relative: null };
  }

  const parts = relativeParts(token, options);
  const relative = relativeTarget(parts, token, options);
  const target = relative ?? absoluteTarget(raw, token, options);
  return target ? { target, relative: parts } : null;
}

export function parseAssistantFileLink(raw: string, options: AssistantHrefParseOptions = {}) {
  const token = raw?.trim();
  return token
    ? (candidate(raw, token, parseInlinePathToken(token), options)?.target ?? null)
    : null;
}

function comparePath(value: string) {
  return /^[A-Z]:/i.test(value) ? value.toLowerCase() : value;
}

function relativeTo(path: string, directory: string) {
  const base = directory.replace(/\/+$/, "") || "/";
  const prefix = base === "/" ? "/" : `${base}/`;
  if (comparePath(path) === comparePath(base)) return ".";
  return comparePath(path).startsWith(comparePath(prefix))
    ? path.slice(prefix.length) || "."
    : null;
}

export function classifyAssistantFileLink(
  raw: string,
  options: AssistantHrefParseOptions = {},
): AssistantFileLinkClassification | null {
  const token = raw?.trim();
  if (!token) return null;
  const inline = parseInlinePathToken(token);
  if (external(token, inline)) return { kind: "external", raw };
  if (!options.explicitLink && /\s/.test(token)) return null;
  const match = candidate(token, token, inline, options);
  if (!match) return null;
  const workspace = rootPath(options.workspaceRoot);
  const path = match.relative?.path;
  if (
    !options.explicitLink &&
    workspace &&
    path &&
    !path.includes("/") &&
    !isAbsolutePath(path) &&
    relativeTo(match.target.path, workspace) !== null
  ) {
    return { kind: "ambiguousFileCandidate", target: match.target };
  }
  return { kind: "directFile", target: match.target };
}

export function isFileLookingAssistantToken(raw: string) {
  const token = tidy(raw);
  if (!token || /\s/.test(token) || token.includes("://")) return false;
  const parts = relativeParts(token, { explicitLink: true });
  return parts !== null && plausiblePath(parts.path);
}

export function normalizeInlinePathTarget(
  raw: string,
  cwd?: string,
): NormalizedInlinePathTarget | null {
  const normalized = rootPath(raw);
  if (!normalized) return null;
  const base = rootPath(cwd);
  const sameRootSpace =
    base &&
    ((isAbsolutePath(base) && isAbsolutePath(normalized)) ||
      (isHomePath(base) && isHomePath(normalized)));
  let path = sameRootSpace ? (relativeTo(normalized, base) ?? normalized) : normalized;
  if (path.startsWith("./")) path = path.slice(2) || ".";
  if (path === "." || path === "~") return { directory: path };
  if (path.endsWith("/")) {
    const trimmed = path.replace(/\/+$/, "");
    if (!trimmed) return { directory: "/" };
    return { directory: driveOnly.test(trimmed) ? `${trimmed}/` : trimmed };
  }
  return { directory: path.slice(0, Math.max(0, path.lastIndexOf("/"))) || ".", file: path };
}
