import { appAddress, type WebLinkTarget } from "@stoa/agent-core/external-link";
import { signal } from "@stoa/view";
import { text } from "@/i18n/text";
import { api, type HostPreviewSession } from "./api";
import { inNativeShell, openAppLink, openExternalUrl } from "./native-bridge";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export interface HostPreviewConfig {
  previewEnabled: () => boolean;
  /** Whether this device opens web pages in browser Panes, so a link can open in either place. */
  browserPanes: () => boolean;
  /** Where web links open when the person does not choose. */
  linkTarget: () => WebLinkTarget;
  /** The Host running on this computer, whose localhost the system browser reaches itself. */
  localDaemonId: () => string | null;
  /** The file manager's name (Finder, File Explorer) when this device opens `daemonId`'s files
   * itself, which only the Desktop app on that Host's computer does. */
  fileManager: (daemonId: string) => string | null;
  openPane: (daemonId: string, paneId: string, url: string) => boolean;
  openWebPane: (daemonId: string, paneId: string, url: string) => boolean;
  onError: (reason: unknown) => void;
}

const activeConfig = signal<HostPreviewConfig | null>(null);
const paneLinks = new Map<string, { daemonId: () => string | undefined; paneId: string }>();

/** Connects the active Workspace shell's Host preview policy to link openers across Panes. */
export function configureHostPreview(config: HostPreviewConfig): () => void {
  activeConfig.set(config);
  return () => {
    if (activeConfig.peek() === config) activeConfig.set(null);
  };
}

/** Whether links can offer opening in a browser Pane as well as outside, read reactively. */
export function webLinkChoice(): boolean {
  return activeConfig()?.browserPanes() ?? false;
}

/** Whether `daemonId` is the Host on this computer, so its localhost is this device's own. */
export function hostOnThisComputer(daemonId: string): boolean {
  return activeConfig.peek()?.localDaemonId() === daemonId;
}

/** The file manager that opens the files of `daemonId` on this device, if any (see
 * `HostPreviewConfig.fileManager`). */
export function hostFileManager(daemonId: string): string | null {
  return activeConfig()?.fileManager(daemonId) ?? null;
}

/** `hostFileManager` for the Host of the Agent Pane connection `serverId`. */
export function paneFileManager(serverId: string | undefined): string | null {
  const config = activeConfig();
  const daemonId = serverId ? paneLinks.get(serverId)?.daemonId() : undefined;
  return config && daemonId ? config.fileManager(daemonId) : null;
}

/** Shows a failure to open a link where the shell shows its errors. */
export function reportLinkError(reason: unknown) {
  activeConfig.peek()?.onError(reason);
}

/** Associates an Agent link with the Stoa Pane from which it was opened. */
export function registerPaneDaemon(
  serverId: string,
  daemonId: () => string | undefined,
  paneId: string,
): () => void {
  const pane = { daemonId, paneId };
  paneLinks.set(serverId, pane);
  return () => {
    if (paneLinks.get(serverId) === pane) paneLinks.delete(serverId);
  };
}

export function isLoopbackAddress(url: URL): boolean {
  return LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
}

export function parseWebAddress(url: string): URL | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : null;
  } catch {
    return null;
  }
}

export function hostPreviewInputError(input: string): string {
  const parsed = parseWebAddress(input.trim());
  return parsed?.protocol === "https:" && isLoopbackAddress(parsed)
    ? text("previews.web.httpsUnsupported")
    : text("previews.web.addressHint");
}

/** True when `url` is a plain HTTP loopback URL (`localhost`, `127.0.0.1`, `[::1]`) with a port. */
export function isHostLoopbackUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" || parsed.username || parsed.password) return false;
    if (!isLoopbackAddress(parsed)) return false;
    const port = Number(parsed.port || "80");
    return Number.isInteger(port) && port >= 1 && port <= 65_535;
  } catch {
    return false;
  }
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Normalizes user input from the preview dialog (`5173`, `:5173`, `localhost:5173/app`,
 * `http://127.0.0.1:3000`) into a canonical loopback HTTP URL, or returns `null` if invalid.
 */
export function normalizeHostPreviewInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 8192 || hasControlChar(trimmed)) return null;
  let candidate: string;
  if (/^:?\d{1,5}(\/.*)?$/.test(trimmed)) {
    const normalized = trimmed.startsWith(":") ? trimmed.slice(1) : trimmed;
    candidate = `http://localhost:${normalized}`;
  } else if (trimmed.includes("://")) {
    candidate = trimmed;
  } else {
    candidate = `http://${trimmed}`;
  }
  if (!isHostLoopbackUrl(candidate)) return null;
  const parsed = new URL(candidate);
  if (parsed.pathname.startsWith("//")) return null;
  const port = Number(parsed.port || "80");
  const host = parsed.hostname.toLowerCase();
  const displayHost = host === "::1" ? "[::1]" : host;
  return `http://${displayHost}:${port}${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/** Formats a canonical loopback URL concisely for recent-address buttons. */
export function compactLoopbackLabel(address: string): string {
  try {
    const parsed = new URL(address);
    const port = parsed.port || "80";
    const host = parsed.hostname === "::1" ? "[::1]" : parsed.hostname;
    const suffix =
      parsed.pathname === "/" && !parsed.search && !parsed.hash
        ? ""
        : `${parsed.pathname}${parsed.search}${parsed.hash}`;
    return `${host}:${port}${suffix}`;
  } catch {
    return address;
  }
}

/**
 * Opens a Host loopback URL in a new browser window/tab.
 *
 * On desktop/mobile browsers, opens a placeholder tab synchronously before the API call so popup
 * blockers do not suppress it, then replaces its location with the one-time preview grant URL.
 */
export async function openHostPreviewSession(
  daemonId: string,
  url: string,
): Promise<HostPreviewSession> {
  // Pre-open a tab on standard web browsers so Safari/Chrome popup blockers allow navigation after
  // the async `POST /api/daemons/{id}/preview` call resolves.
  const native = inNativeShell();
  const placeholder = !native ? window.open("about:blank", "_blank") : null;
  if (placeholder) placeholder.opener = null;
  try {
    const session = await api.openHostPreview(daemonId, url);
    if (placeholder && !placeholder.closed) {
      placeholder.location.replace(session.url);
    } else {
      await openExternalUrl(session.url);
    }
    return session;
  } catch (error) {
    if (placeholder && !placeholder.closed) placeholder.close();
    throw error;
  }
}

/**
 * Opens web links from an Agent or Terminal Pane in the active shell, at `target` when the person
 * chose where and otherwise where this device's setting says. A browser Pane opens beside the
 * source Pane; outside, a Host's localhost goes through its preview gateway, except that this
 * computer's own Host is opened at its address as it is.
 */
export async function openHostLink(
  daemonId: string | undefined,
  url: string,
  paneId?: string,
  target?: WebLinkTarget,
): Promise<void> {
  if (appAddress(url)) {
    try {
      await openAppLink(url);
    } catch (error) {
      reportLinkError(error);
    }
    return;
  }
  const parsed = parseWebAddress(url);
  const config = activeConfig.peek();
  const where = target ?? config?.linkTarget() ?? "pane";
  if (!daemonId || !parsed || !isLoopbackAddress(parsed)) {
    if (
      where === "pane" &&
      daemonId &&
      paneId &&
      parsed &&
      !parsed.username &&
      !parsed.password &&
      config?.openWebPane(daemonId, paneId, parsed.href)
    )
      return;
    await openExternalUrl(url).catch(reportLinkError);
    return;
  }
  if (!config) return;
  try {
    if (where === "external" && config.localDaemonId() === daemonId) {
      await openExternalUrl(parsed.href);
      return;
    }
    if (!isHostLoopbackUrl(url)) throw new Error(hostPreviewInputError(url));
    if (!config.previewEnabled()) throw new Error(text("previews.web.notConfigured"));
    if (where === "pane" && paneId && config.openPane(daemonId, paneId, url)) return;
    await openHostPreviewSession(daemonId, url);
  } catch (error) {
    config.onError(error);
  }
}

/** External link opener installed into `@stoa/agent-core`. */
export async function openAgentExternalUrl(
  url: string,
  serverId?: string,
  target?: WebLinkTarget,
): Promise<void> {
  const pane = serverId ? paneLinks.get(serverId) : undefined;
  await openHostLink(pane?.daemonId(), url, pane?.paneId, target);
}
