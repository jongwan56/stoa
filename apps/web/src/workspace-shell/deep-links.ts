import type { AppHandoff } from "../generated/v3-http-api.schema";
import { recordTelemetry } from "../telemetry";

/** A link that a notification, push action or app URL asked to open, held until the shell routes
 * it; publishing also announces it with a `stoa-native-deep-link` event. */
export interface PendingDeepLink {
  url: string;
  source: "appUrlOpen" | "launchUrl" | "pushAction" | "desktopNotification" | "unknown";
  receivedAt: number;
  /** The launch URL this link repeats: a tap that starts the app also arrives as a push action. */
  launch?: string;
}
let pendingDeepLink: PendingDeepLink | null = null;

/**
 * The launch link this window has already routed. The Android shell answers every page load of an
 * Activity with the link that started it, so a reload would otherwise open that Pane again in place
 * of the one the person moved on to. `sessionStorage` lasts across reloads of this window and not
 * into another Activity, whose WebView starts empty.
 */
const ROUTED_LAUNCH_KEY = "stoa.deepLink.routedLaunch";

function launchOf(link: PendingDeepLink) {
  return link.source === "launchUrl" ? link.url : link.launch;
}

function samePane(left: string, right: string) {
  try {
    return new URL(left).searchParams.get("paneId") === new URL(right).searchParams.get("paneId");
  } catch {
    return false;
  }
}

function rememberLaunch(link: PendingDeepLink) {
  const launch = launchOf(link);
  if (!launch) return;
  try {
    window.sessionStorage.setItem(ROUTED_LAUNCH_KEY, launch);
  } catch {
    // Without storage a reload opens the launch link once more.
  }
}

function routedLaunch() {
  try {
    return window.sessionStorage.getItem(ROUTED_LAUNCH_KEY);
  } catch {
    return null;
  }
}

export function publishDeepLink(url: string, source: PendingDeepLink["source"] = "unknown") {
  if (source === "launchUrl" && routedLaunch() === url) return;
  // A notification tap that starts the app reports its link twice, as the launch URL and as the
  // push action. The repeat carries the launch link, which counts as routed only once the repeat
  // is; a page replaced before then still gets the launch link again. A tap elsewhere supersedes it.
  const replaced = pendingDeepLink ? launchOf(pendingDeepLink) : undefined;
  const repeats = replaced && source !== "launchUrl" && samePane(replaced, url);
  if (pendingDeepLink && !repeats) rememberLaunch(pendingDeepLink);
  pendingDeepLink = {
    url,
    source,
    receivedAt: performance.now(),
    ...(repeats ? { launch: replaced } : {}),
  };
  recordTelemetry("client.deep_link_received", { tags: { source } });
  window.dispatchEvent(new CustomEvent("stoa-native-deep-link", { detail: pendingDeepLink }));
}

export function peekPendingDeepLink() {
  return pendingDeepLink;
}

export function clearPendingDeepLink(link: PendingDeepLink) {
  if (pendingDeepLink === link) pendingDeepLink = null;
}

/** Routing has finished with this link, whether it opened, was missing or was superseded. */
export function settleDeepLink(link: PendingDeepLink) {
  clearPendingDeepLink(link);
  rememberLaunch(link);
}

/** The Pane ID named by a `/open?paneId=...` address, or null for any other route. */
export function paneIdFromOpenLocation(
  location: Pick<Location, "pathname" | "search"> = window.location,
): string | null {
  if (location.pathname !== "/open") return null;
  const paneId = new URLSearchParams(location.search).get("paneId")?.trim() ?? "";
  return paneId ? paneId : null;
}

/** Canonical same-origin path for opening a Pane by ID. */
export function canonicalOpenPanePath(paneId: string): string {
  return `/open?paneId=${encodeURIComponent(paneId)}`;
}

/** Validates an optional post-registration destination; falls back to `/` for anything else. */
export function safeReturnPath(path: string | undefined): string {
  if (!path?.startsWith("/open?")) return "/";
  try {
    const parsed = new URL(path, "https://stoa.invalid");
    if (parsed.origin !== "https://stoa.invalid" || parsed.pathname !== "/open") return "/";
    const paneId = parsed.searchParams.get("paneId")?.trim() ?? "";
    return paneId ? canonicalOpenPanePath(paneId) : "/";
  } catch {
    return "/";
  }
}

/** The link that hands a Pane URL, which carries no secret, to an installed Stoa app (Desktop or
 * Android) of this Server's distribution, through its URL scheme. */
export function appOpenPaneLink(url: string, handoff: AppHandoff): string {
  return `${handoff.urlScheme}://open?link=${encodeURIComponent(url)}`;
}
