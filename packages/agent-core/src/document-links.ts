import type { StoaDaemonClient } from "@stoa/agent-core/client";
import {
  type FileLocation,
  isWorkspaceRoot,
  placeInWorkspace,
} from "@stoa/agent-core/host-file-location";
import { text } from "@stoa/agent-core/i18n/text";
import type { InlinePathTarget } from "@stoa/agent-core/path-links";
import {
  AmbiguousFile,
  type DocumentLink,
  type FindPaths,
  type LinkDestination,
  linkDestination,
  searchHost,
} from "@stoa/agent-core/path-resolution";
import type { Toaster } from "@stoa/agent-core/toast";
import { type ExternalUrlContext, openExternalUrl, type WebLinkTarget } from "./external-link";
import { paneResources } from "./pane-resources";
import type { ResourceOptions } from "./resource";

/** Where the links of one document lead from: its Host, folder and what opens a file. */
export interface LinkScope {
  client?: {
    readFile?: StoaDaemonClient["readFile"];
    getDirectorySuggestions: FindPaths;
  } | null;
  serverId?: string;
  workspaceRoot?: string;
  /** The folder relative links start from, when it is not the workspace's own. */
  documentFolder?: string;
  /** Opens the file a link leads to. */
  openFile?: (target: InlinePathTarget, exact?: boolean) => void;
  toast?: Toaster | null;
}

/**
 * The links of a document in a Pane. `scope` is read each time a link is resolved or pressed, so
 * one value serves a document whose Host or folder changes.
 */
export interface PaneLinks {
  scope(): LinkScope;
}

type Search = Extract<LinkDestination, { kind: "search" }>;

/** Asks the Host the links' scope has now, or finds nothing while none is connected. */
function findPaths(links: PaneLinks): FindPaths {
  return async (request) => {
    const client = links.scope().client;
    if (!client) return { entries: [], error: null };
    const { entries, error } = await client.getDirectorySuggestions(request);
    return { entries, error };
  };
}

/** The Host search for a file a link only names, cached once found for the scope's folder. */
function hostSearch(
  links: PaneLinks,
  scope: LinkScope,
  { suffix, token, guess }: Search,
): ResourceOptions<InlinePathTarget> {
  return {
    key: [
      "stoaDocumentLink",
      scope.serverId,
      scope.workspaceRoot,
      suffix,
      guess.path,
      guess.lineStart,
      guess.lineEnd,
    ],
    freshFor: Infinity,
    load: () =>
      searchHost({
        suffix,
        token,
        guess,
        workspaceRoot: scope.workspaceRoot,
        find: findPaths(links),
      }),
  };
}

/** Whether the scope still reads links from the same Host and folders. */
function sameFolders(before: LinkScope, now: LinkScope) {
  return (
    before.serverId === now.serverId &&
    before.workspaceRoot === now.workspaceRoot &&
    before.documentFolder === now.documentFolder
  );
}

/** What a link leads to: a web, mail or device address, a Host file or folder, or nowhere. */
export type LinkKind =
  | { kind: "web" | "mail" | "app"; url: string }
  /** `guess` is where the link points before the Host finds a file it only names. */
  | { kind: "file"; guess: InlinePathTarget }
  | { kind: "none" };

export function linkKind(links: PaneLinks, link: DocumentLink): LinkKind {
  const destination = linkDestination(link, links.scope());
  if (!destination) return { kind: "none" };
  if (destination.kind === "url")
    return {
      kind: /^mailto:/i.test(destination.url)
        ? "mail"
        : /^https?:/i.test(destination.url)
          ? "web"
          : "app",
      url: destination.url,
    };
  return {
    kind: "file",
    guess: destination.kind === "file" ? destination.target : destination.guess,
  };
}

/**
 * The Host file or folder a link leads to, once the Host finds one the link only names. Null when
 * it leads elsewhere, when the Host finds nothing (the Pane says so) and when the Pane's folders
 * changed while the Host searched.
 */
export async function linkedFile(
  links: PaneLinks,
  link: DocumentLink,
): Promise<InlinePathTarget | null> {
  const scope = links.scope();
  const destination = linkDestination(link, scope);
  if (!destination || destination.kind === "url") return null;
  if (destination.kind === "file") return destination.target;
  let found: InlinePathTarget;
  try {
    found = await paneResources.fetch(hostSearch(links, scope, destination));
  } catch (error) {
    const now = links.scope();
    if (!sameFolders(scope, now)) return null;
    if (error instanceof AmbiguousFile) now.toast?.error(error);
    else
      now.toast?.show(text("common.errors.noFileFound", { token: destination.token }), {
        tone: "error",
        testID: "assistant-file-link-not-found-toast",
      });
    return null;
  }
  return sameFolders(scope, links.scope()) ? found : null;
}

/**
 * Follows a pressed link: a file opens in a file Pane, a URL outside (at `target` when the person
 * chose where), and a file the link only names opens once the Host finds it, or the Pane says there
 * is no such file. Neither happens when the Pane's folders changed while the Host searched.
 */
export async function openLink(links: PaneLinks, link: DocumentLink, target?: WebLinkTarget) {
  const scope = links.scope();
  const destination = linkDestination(link, scope);
  if (!destination) return;
  if (destination.kind === "url") {
    const context: ExternalUrlContext = {};
    if (scope.serverId) context.serverId = scope.serverId;
    if (target) context.target = target;
    return openExternalUrl(destination.url, context);
  }
  // A file the link names opens at once; one the Host has to find, once it does.
  if (destination.kind === "file") return scope.openFile?.(destination.target);
  const found = await linkedFile(links, link);
  if (found) links.scope().openFile?.(found);
}

/**
 * The path a link's tooltip names: from the workspace when the file lies in it (`.` for the
 * workspace itself), whole otherwise, with its line or lines.
 */
export function linkTooltipPath(target: FileLocation, workspaceRoot?: string): string {
  const { path, lineStart, lineEnd } = target;
  let shown = path;
  if (workspaceRoot)
    shown = isWorkspaceRoot(path, workspaceRoot)
      ? "."
      : (placeInWorkspace(path, workspaceRoot)?.relativePath ?? path);
  if (!lineStart) return shown;
  return lineEnd && lineEnd !== lineStart
    ? `${shown}:${lineStart}-${lineEnd}`
    : `${shown}:${lineStart}`;
}

/**
 * The file a link leads to, for its tooltip: known at once, or once the Host search for a file the
 * link only names is cached. Reading `target` neither keeps nor starts that search; `prefetch`
 * (as a pointer comes over the link) does.
 */
export function linkFile(links: PaneLinks, link: DocumentLink) {
  const { serverId, workspaceRoot, documentFolder } = links.scope();
  const destination = linkDestination(link, { workspaceRoot, documentFolder });
  const search =
    destination?.kind === "search"
      ? hostSearch(links, { serverId, workspaceRoot }, destination)
      : null;
  return {
    workspaceRoot,
    /** The file, once known; reading it follows the Host search as it arrives. */
    target(): InlinePathTarget | null {
      if (search) return paneResources.read<InlinePathTarget>(search.key).data ?? null;
      return destination?.kind === "file" ? destination.target : null;
    },
    prefetch() {
      if (search) void paneResources.fetch(search).catch(() => {});
    },
  };
}
