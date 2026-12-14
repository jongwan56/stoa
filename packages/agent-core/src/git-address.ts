import { getForgeDefinition } from "@stoa/agent-core/forge-branding";

/** Where a Git remote lives: its host and the repository's path there. */
export type GitRemote = {
  /** How the remote is reached; `scp` is the `user@host:path` form, which names no scheme. */
  scheme: "scp" | "ssh" | "http" | "https";
  host: string;
  /** The repository's path on the host, without slashes around it or a `.git` ending. */
  path: string;
  /** Set only when the URL names a port other than its scheme's usual one. */
  port?: string;
};

const usualPort: Record<string, string> = { ssh: "22", http: "80", https: "443" };
const hostName = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;
const scpForm = /^[^@]+@([^:]+):(.+)$/u;

/** A host name as it compares: without case, surrounding space or trailing dots. */
export function canonicalHost(name: string): string {
  return name.trim().toLowerCase().replace(/\.+$/, "");
}

function gitRemote(
  scheme: GitRemote["scheme"],
  rawHost: string,
  rawPath: string,
  port?: string,
): GitRemote | null {
  const host = canonicalHost(rawHost);
  const path = rawPath
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/, "");
  if (!hostName.test(host) || path === "") return null;
  return port === undefined ? { scheme, host, path } : { scheme, host, path, port };
}

function decodedPath(url: URL): string | null {
  try {
    return decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
}

/** Reads a remote URL in the forms Git accepts, or null when it does not name a host and a repository. */
export function parseGitRemote(remoteUrl: string): GitRemote | null {
  const text = remoteUrl.trim();
  if (text === "") return null;
  const scp = text.includes("://") ? null : scpForm.exec(text);
  if (scp) return gitRemote("scp", scp[1] ?? "", scp[2] ?? "");

  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const scheme = url.protocol.replace(/:$/, "");
  if (scheme !== "ssh" && scheme !== "http" && scheme !== "https") return null;
  const path = decodedPath(url);
  if (path === null) return null;
  const port = url.port !== "" && url.port !== usualPort[scheme] ? url.port : undefined;
  return gitRemote(scheme, url.hostname, path, port);
}

/** The forge's public hosts, such as `github.com` and `ssh.github.com` for GitHub; the site first. */
function publicHosts(forge: string): string[] {
  return (getForgeDefinition(forge)?.cloudHosts ?? []).map(canonicalHost);
}

/** Whether `host` is one of the forge's public hosts rather than a self-hosted one. */
export function isPublicForgeHost(forge: string, host: string): boolean {
  return publicHosts(forge).includes(canonicalHost(host));
}

/**
 * The host serving the web pages for a remote on `host`: the forge's public site for any of its
 * public hosts (`ssh.github.com` gives `github.com`), otherwise the host itself.
 */
export function forgeSiteHost(forge: string, host: string): string {
  const hosts = publicHosts(forge);
  const own = canonicalHost(host);
  return hosts.includes(own) ? (hosts[0] ?? own) : own;
}
