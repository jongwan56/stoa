import type { ForgeWeb } from "@stoa/agent-protocol/pane-wire";
import { forgeRoutes, type ReferenceMark } from "./forge-routes";
import { forgeSiteHost, isPublicForgeHost, parseGitRemote } from "./git-address";

type Remote = {
  remoteUrl: string | null | undefined;
  forgeWeb?: ForgeWeb | null;
};

export type ForgeBranchTreeUrlInput = Remote & { branch: string | null | undefined };
export type ForgeBlobUrlInput = ForgeBranchTreeUrlInput & {
  path: string | null | undefined;
  lineStart?: number;
  lineEnd?: number;
};
export type ForgeReferenceUrlInput = Remote & {
  repo?: string | null;
  sigil: ReferenceMark;
  number: number;
};

const escapePath = (path: string) =>
  path
    .split("/")
    .map((name) => encodeURIComponent(name))
    .join("/");

function repoPath(path: string): boolean {
  const names = path.split("/").filter(Boolean);
  return names.length > 0 && names.every((name) => name !== "..");
}

function targetForge(forge: string, remote: Remote) {
  const origin = remote.remoteUrl && parseGitRemote(remote.remoteUrl);
  if (!origin || !repoPath(origin.path)) return null;

  const host = remote.forgeWeb?.host ?? forgeSiteHost(forge, origin.host);
  const localWeb =
    !isPublicForgeHost(forge, origin.host) &&
    (origin.scheme === "https" || origin.scheme === "http");
  const scheme = localWeb ? origin.scheme : "https";
  const port = localWeb && origin.port ? `:${origin.port}` : "";
  return { origin: `${scheme}://${host}${port}`, repo: origin.path };
}

function branchPath(forge: string, input: ForgeBranchTreeUrlInput) {
  const rules = forgeRoutes(forge);
  const target = targetForge(forge, input);
  const branch = input.branch?.trim();
  if (!rules || !target || !branch || branch === "HEAD") return null;
  return { rules, base: `${target.origin}/${target.repo}`, branch: escapePath(branch) };
}

function normalizeRelative(path: string | null | undefined) {
  const stack: string[] = [];
  for (const directory of path?.trim().split(/[/\\]+/) ?? []) {
    if (!directory || directory === ".") continue;
    if (directory === "..") {
      if (!stack.length) return null;
      stack.pop();
    } else {
      stack.push(encodeURIComponent(directory));
    }
  }
  return stack.length ? stack.join("/") : null;
}

export function buildForgeBranchTreeUrl(forge: string, input: ForgeBranchTreeUrlInput) {
  const browse = branchPath(forge, input);
  return browse ? `${browse.base}${browse.rules.branchTree}${browse.branch}` : null;
}

export function buildForgeBlobUrl(forge: string, input: ForgeBlobUrlInput) {
  const browse = branchPath(forge, input);
  const file = normalizeRelative(input.path);
  if (!browse || !file) return null;
  const line =
    input.lineStart && input.lineStart > 0
      ? browse.rules.lineFragment(input.lineStart, input.lineEnd)
      : "";
  return `${browse.base}${browse.rules.branchFile}${browse.branch}/${file}${line}`;
}

export function buildForgeReferenceUrl(forge: string, input: ForgeReferenceUrlInput) {
  if (!Number.isSafeInteger(input.number) || input.number < 1) return null;
  const destination = targetForge(forge, input);
  const page = forgeRoutes(forge)?.referencePage[input.sigil];
  if (!destination || !page) return null;
  const repository = input.repo ?? input.forgeWeb?.referenceRepository ?? destination.repo;
  if (!repoPath(repository)) return null;
  return `${destination.origin}/${repository}${page}${input.number}`;
}

export function buildForgeChecksUrl(forge: string, url: string) {
  const suffix = forgeRoutes(forge)?.checksPage;
  if (!suffix) return null;
  try {
    const href = new URL(url);
    if (href.protocol !== "https:" && href.protocol !== "http:") return null;
    href.pathname = href.pathname.replace(/\/$/, "") + suffix;
    return href.href;
  } catch {
    return null;
  }
}

export function hasForgeWebUrls(forge: string) {
  return forgeRoutes(forge) !== undefined;
}
