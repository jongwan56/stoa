import { text } from "@stoa/agent-core/i18n/text";
import { isAbsolutePath } from "@stoa/agent-core/local-file-path";
import { appAddress } from "./external-link";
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
  /** A web, mail or device application address. */
  | { kind: "url"; url: string }
  | { kind: "file"; target: InlinePathTarget }
  | { kind: "search"; suffix: string; token: string; guess: InlinePathTarget };

export class AmbiguousFile extends Error {}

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
 * The exact file or a unique match the Host finds under the workspace whose path ends in `suffix`, kept at the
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
        limit: 2,
      });
    } catch {
      // A Host that cannot be asked finds nothing, as the Pane tells the user.
    }
    const files = reply?.error ? [] : (reply?.entries.filter(({ kind }) => kind === "file") ?? []);
    const exact = files.find(({ path }) => forward(path) === suffix);
    if (!exact && files.length > 1)
      throw new AmbiguousFile(text("common.errors.ambiguousFile", { token }));
    const file = exact ?? files[0];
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
  } catch (error) {
    if (error instanceof AmbiguousFile) throw error;
    return target;
  }
}

/**
 * Where `link` leads, or null when it leads nowhere the Pane opens, such as an address in a scheme
 * that can execute code. A written link is read as an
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
    relativePathBase: written ? base.documentFolder : undefined,
    decodeHref: decode,
    explicitLink: written,
  });
  if (!found) return null;
  if (found.kind === "external")
    return /^(https?|mailto):/i.test(found.raw) || (written && appAddress(found.raw))
      ? { kind: "url", url: found.raw }
      : null;
  const { target } = found;
  const root = base.workspaceRoot?.trim();
  const inside = root ? insideWorkspace(target.path, root) : null;
  const direct = found.kind === "directFile";
  if (
    direct &&
    (!code || /^(?:\.{1,2}|~)[\\/]/.test(token) || fromFileSystemRoot(token) || inside === null)
  )
    return { kind: "file", target };
  if (!root) return null;
  const suffix = inside ?? forward(target.path).split("/").at(-1) ?? target.path;
  return { kind: "search", suffix, token, guess: target };
}
