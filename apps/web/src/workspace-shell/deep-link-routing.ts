import { type Accessor, effect, onCleanup, untrack } from "@stoa/view";
import { noteUserInput } from "../access-activity";
import { api } from "../api";
import type { ResolvedFocusTarget } from "../focus-target";
import type { Projection } from "../model";
import { recordTelemetry } from "../telemetry";
import { type PendingDeepLink, peekPendingDeepLink, settleDeepLink } from "./deep-links";

/** Opens the Pane that a notification or launch link names (`/open?paneId=`), refreshing the
 * projection once when it does not know the Pane yet. While Host keys or unlocked workspaces are
 * still initializing (`hostsSettled() === false`), missing links wait instead of failing early. A
 * later link supersedes one still waiting. */
export function deepLinkRouting(
  currentProjection: Accessor<Projection | null>,
  reload: () => Promise<Projection>,
  onOpen: (target: ResolvedFocusTarget) => void,
  onMissing?: (url: string) => void,
  hostsSettled: Accessor<boolean> = () => true,
) {
  const routingDeepLink: { current: PendingDeepLink | null } = { current: null };
  let latestLink: PendingDeepLink | null = null;
  let routeCurrent: ((link: PendingDeepLink) => void) | null = null;

  const resolve = (urlValue: string, current: Projection) => {
    try {
      const url = new URL(urlValue);
      if (url.origin !== window.location.origin || url.pathname !== "/open") return "invalid";
      const paneId = url.searchParams.get("paneId");
      if (!paneId) return "invalid";
      const tab = Object.values(current.tabs).find((candidate) => candidate.panes[paneId]);
      const workspace = tab
        ? Object.values(current.workspaces).find((candidate) => candidate.tabIds.includes(tab.id))
        : null;
      if (!tab || !workspace) return "missing";
      return { workspaceId: workspace.id, tabId: tab.id, paneId };
    } catch {
      return "invalid";
    }
  };

  const route = (link: PendingDeepLink, initialProjection: Projection) => {
    if (routingDeepLink.current === link) return;
    routingDeepLink.current = link;
    latestLink = link;
    void (async () => {
      let outcome: string | null = null;
      let refreshed = false;
      try {
        let current = initialProjection;
        let target = resolve(link.url, current);
        if (target === "missing") {
          // Wait until Host key checks and workspace reopening finish before treating a Pane as
          // missing or issuing a speculative bootstrap reload.
          if (!untrack(hostsSettled)) return;
          refreshed = true;
          current = await reload();
          if (latestLink !== link) {
            outcome = "superseded";
            settleDeepLink(link);
            return;
          }
          target = resolve(link.url, current);
          if (target === "missing" && !untrack(hostsSettled)) return;
        }
        // A later tap takes precedence over an earlier request awaiting a fresh snapshot.
        if (latestLink !== link) {
          outcome = "superseded";
          settleDeepLink(link);
          return;
        }
        if (typeof target !== "string") {
          noteUserInput();
          onOpen(target);
          // A native tap also counts when the destination already had focus.
          const cursor = current.agentStatuses[target.paneId]?.notificationCursor;
          if (cursor) void api.readNotifications(target.paneId, cursor).catch(() => {});

          outcome = "opened";
        } else {
          outcome = target === "missing" ? "targetMissing" : "invalid";
          if (target === "missing") onMissing?.(link.url);
        }
        settleDeepLink(link);
      } catch {
        // A concurrent update (for example a superseded refresh) may already have populated the
        // latest projection even when this refresh failed.
        const latest = untrack(currentProjection);
        const recovered = latest && latestLink === link ? resolve(link.url, latest) : "missing";
        if (typeof recovered !== "string" && latest) {
          noteUserInput();
          onOpen(recovered);
          const cursor = latest.agentStatuses[recovered.paneId]?.notificationCursor;
          if (cursor) void api.readNotifications(recovered.paneId, cursor).catch(() => {});
          settleDeepLink(link);
          outcome = "opened";
        } else {
          // Keep the link for the next projection update if the refresh itself failed.
          outcome = "refreshFailed";
        }
      } finally {
        if (outcome !== null) {
          recordTelemetry("client.deep_link_result", {
            durationMs: performance.now() - link.receivedAt,
            values: { refreshed: refreshed ? 1 : 0 },
            tags: { source: link.source, result: outcome },
          });
        }
        if (routingDeepLink.current === link) routingDeepLink.current = null;
      }
    })();
  };

  const listener = (event: Event) => {
    const detail = (event as CustomEvent<Partial<PendingDeepLink>>).detail;
    if (typeof detail?.url !== "string") return;
    const pending = peekPendingDeepLink();
    const link: PendingDeepLink =
      pending?.url === detail.url
        ? pending
        : { url: detail.url, source: detail.source ?? "unknown", receivedAt: performance.now() };
    latestLink = link;
    routeCurrent?.(link);
  };
  window.addEventListener("stoa-native-deep-link", listener);
  onCleanup(() => window.removeEventListener("stoa-native-deep-link", listener));

  effect(() => {
    const projection = currentProjection();
    // Subscribe so a deferred link retries once Host keys and workspaces finish settling.
    hostsSettled();
    if (!projection) return;
    untrack(() => {
      routeCurrent = (link) => route(link, projection);
      const pending = peekPendingDeepLink();
      if (pending) route(pending, projection);
    });
  });
}
