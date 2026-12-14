import { text } from "@/i18n/text";
import { type AndroidDownload, androidDownloads } from "./native-bridge";
import { recordTelemetry } from "./telemetry";

export function downloadState(item: AndroidDownload) {
  if (item.status === 8) return text("downloads.state.saved");
  if (item.status === 16) return text("downloads.state.failed", { reason: item.reason });
  if (item.status === 4) {
    return (
      (
        {
          1: text("downloads.state.waitingRetry"),
          2: text("downloads.state.waitingNetwork"),
          3: text("downloads.state.waitingWifi"),
        } as Record<number, string>
      )[item.reason] ?? text("downloads.state.pausedUnknown")
    );
  }
  if (item.status === 2 && item.bytes > 0) {
    return item.total > 0
      ? text("downloads.state.downloadingPercent", {
          percent: Math.min(100, Math.floor((item.bytes / item.total) * 100)),
        })
      : text("downloads.state.downloading");
  }
  return text("downloads.state.pending");
}

export function activeDownload(item: AndroidDownload) {
  return [1, 2, 4].includes(item.status);
}

// No filenames or URLs enter diagnostics; session IDs pair samples with Server logs.
export function downloadTags(item: AndroidDownload) {
  const match = new URL(item.url).pathname.match(
    /\/daemons\/([0-9a-f-]+)\/downloads\/([0-9a-f-]+)$/i,
  );
  return {
    downloadId: item.id,
    shellVersion: item.shellVersion ?? "unknown",
    ...(match?.[1] && match[2] ? { daemonId: match[1], downloadSession: match[2] } : {}),
  };
}

export function createDownloadObserver() {
  const seen = new Map<
    string,
    { status: number; reason: number; bytes: number; changedAt: number; delayed: boolean }
  >();
  return (items: AndroidDownload[], now = Date.now()) => {
    for (const item of items) {
      const previous = seen.get(item.id);
      const changedAt = !previous || previous.bytes !== item.bytes ? now : previous.changedAt;
      const delayed = activeDownload(item) && now - changedAt >= 30_000;
      if (
        !previous ||
        previous.status !== item.status ||
        previous.reason !== item.reason ||
        (delayed && !previous.delayed)
      ) {
        recordTelemetry(delayed ? "download.delayed" : "download.state", {
          durationMs: Math.max(0, now - item.createdAt),
          tags: {
            ...downloadTags(item),
            network: item.network ?? "unknown",
            vpn: item.vpn ?? false,
            validated: item.validated ?? false,
            metered: item.metered ?? false,
          },
          values: {
            status: item.status,
            reason: item.reason,
            bytes: item.bytes,
            total: item.total,
            idleMs: now - changedAt,
            restrictBackground: item.restrictBackground ?? 0,
          },
        });
      }
      seen.set(item.id, {
        status: item.status,
        reason: item.reason,
        bytes: item.bytes,
        changedAt,
        delayed,
      });
    }
    const stalled = new Set([...seen].filter(([, value]) => value.delayed).map(([id]) => id));
    for (const id of seen.keys())
      if (!items.some((item) => item.id === id)) {
        seen.delete(id);
        stalled.delete(id);
      }
    return stalled;
  };
}

export async function readAndroidDownloads() {
  return (await androidDownloads()).items;
}
