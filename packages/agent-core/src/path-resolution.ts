import { text } from "@stoa/agent-core/i18n/text";
import { isAbsolutePath } from "@stoa/agent-core/local-file-path";
import type { LinkOrigin } from "./markdown-source";
import {
  classifyAssistantFileLink,
  type InlinePathTarget,
  isFileLookingAssistantToken,
} from "./path-links";

/** A link in a document the Pane draws: where it leads and how it came to be. */
export interface DocumentLink {
  address: string;
  /** Absent for a written Markdown link. */
  origin?: LinkOrigin;
}

/** The folders a document's relative links start from. */
export interface LinkBase {
  workspaceRoot?: string;
  /** The folder of the file the document is, when its links start there. */
  documentFolder?: string;
}

/** What the Host replies when asked for files by the end of their path. */
export interface PathMatches {
  entries: { path: string; kind: "file" | "directory" }[];
  error: string | null;
}

/** Asks the Host for the files under `cwd` whose path ends in `query` (the client's request). */
export type FindPaths = (request: {
  query: string;
  cwd: string;
  includeFiles: true;
  includeDirectories: false;
  matchMode: "suffix";
  limit: number;
}) => Promise<PathMatches>;

/**
 * Where a link leads: a URL, a file, or a file only the Host can find, by the `suffix` of its path
 * (`guess` is where it would be in the workspace itself, `token` the text the user knows it by).
 */
export type LinkDestination =
  /** A web page or a mail address; other schemes would start another app and lead nowhere. */
  | { kind: "url"; url: string }
  | { kind: "file"; target: InlinePathTarget }
  | { kind: "search"; suffix: string; token: string; guess: InlinePathTarget };

const forward = (path: string) => path.replaceAll("\\", "/");
const trimEnd = (folder: string) => forward(folder).replace(/\/+$/, "");

/** `path` relative to the workspace folder `root`, or null outside it. */
function insideWorkspace(path: string, root: string) {
  const prefix = `${trimEnd(root)}/`;
  const value = forward(path);
  return value.startsWith(prefix) ? value.slice(prefix.length) : null;
}

const fromFileSystemRoot = (token: string) => isAbsolutePath(token) || /^file:\/\//i.test(token);

/**
 * The first file the Host finds under the workspace whose path ends in `suffix`, kept at the
 * guessed lines. Rejects with the message the Pane shows when there is none, when the Host cannot
 * be asked, or when there is no workspace to look in.
 */
export async function searchHost({
  suffix,
  token,
  guess,
  workspaceRoot,
  find,
}: {
  suffix: string;
  token: string;
  guess: InlinePathTarget;
  workspaceRoot?: string;
  find: FindPaths;
}): Promise<InlinePathTarget> {
  const cwd = workspaceRoot?.trim();
  if (cwd) {
    let reply: PathMatches | undefined;
    try {
      reply = await find({
        query: suffix,
        cwd,
        includeFiles: true,
        includeDirectories: false,
        matchMode: "suffix",
        limit: 1,
      });
    } catch {
      // A Host that cannot be asked finds nothing, as the Pane tells the user.
    }
    const file = reply?.error ? undefined : reply?.entries.find(({ kind }) => kind === "file");
    if (file) {
      const folder = trimEnd(cwd);
      const below = forward(file.path).replace(/^\/+/, "");
      return { ...guess, path: folder ? `${folder}/${below}` : below };
    }
  }
  throw new Error(text("common.errors.noFileFound", { token }));
}

/**
 * The file a workspace-relative path with folders in it names, preferring one the Host finds deeper
 * in the workspace with the same ending: an agent often writes a path from a folder below the
 * workspace. Any other target, and a search that fails, keep `target` as it is.
 */
export async function findNestedFile({
  target,
  workspaceRoot,
  find,
}: {
  target: InlinePathTarget;
  workspaceRoot?: string;
  find: FindPaths;
}): Promise<InlinePathTarget> {
  const { raw } = target;
  if (fromFileSystemRoot(raw) || raw.startsWith("~/") || raw.endsWith("/")) return target;
  const root = workspaceRoot?.trim();
  const suffix = root ? insideWorkspace(target.path, root) : null;
  if (!suffix?.includes("/") || !isFileLookingAssistantToken(encodeURI(suffix))) return target;
  try {
    return await searchHost({ suffix, token: raw, guess: target, workspaceRoot, find });
  } catch {
    return target;
  }
}

/**
 * Where `link` leads, or null when it leads nowhere the Pane opens, such as an address in a scheme
 * other than the web's and mail's. A written link is read as an
 * address (percent-escapes decoded) from the document's folder; text and inline code are read as
 * typed, from the workspace. A bare file name in text or inline code inside the workspace, and any
 * inline code path the workspace holds, is searched for on the Host; inline code that is no path
 * needs a workspace to search in at all.
 */
export function linkDestination(link: DocumentLink, base: LinkBase): LinkDestination | null {
  const token = link.address.trim();
  const code = link.origin === "inline-code";
  const written = link.origin === undefined || link.origin === "markdown";
  const decode = written || (link.origin === "text" && !isFileLookingAssistantToken(link.address));
  const found = classifyAssistantFileLink(token, {
    workspaceRoot: base.workspaceRoot,
    relativePathBase: base.documentFolder,
    decodeHref: decode,
    explicitLink: written,
  });
  if (!found) return null;
  if (found.kind === "external")
    return /^(https?|mailto):/i.test(found.raw) ? { kind: "url", url: found.raw } : null;
  const { target } = found;
  const root = base.workspaceRoot?.trim();
  const inside = root ? insideWorkspace(target.path, root) : null;
  const direct = found.kind === "directFile";
  if (direct && (!code || fromFileSystemRoot(token) || inside === null))
    return { kind: "file", target };
  if (!root) return null;
  const suffix = inside ?? forward(target.path).split("/").at(-1) ?? target.path;
  return { kind: "search", suffix, token, guess: target };
}
