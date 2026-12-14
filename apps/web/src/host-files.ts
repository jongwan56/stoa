import { setLocalFileOpener } from "@stoa/agent-core/local-files";
import type { PaneReport } from "@stoa/agent-core/services";
import { text as localized } from "@/i18n/text";
import { downloadState, downloadTags } from "./android-downloads";
import {
  localFileManager,
  nativeEnvironment,
  openHostFile,
  startAndroidDownload,
  watchDesktopDownload,
} from "./native-bridge";
import { serverFetch } from "./protocol-guard";
import { recordTelemetry } from "./telemetry";

/** Lets the Host's reveal menus and the Pane header open files when the Desktop app supports it. */
export async function installLocalFileOpener() {
  const label = await localFileManager();
  if (!label) return;
  setLocalFileOpener({
    label,
    open: (path) => openHostFile({ path, reveal: false }),
    reveal: async (path) => {
      await openHostFile({ path, reveal: true });
    },
  });
}

/** The Server's route for a Host file session's bytes. */
export function hostDownloadUrl(daemonId: string, sessionId: string) {
  return new URL(
    `/api/daemons/${encodeURIComponent(daemonId)}/downloads/${encodeURIComponent(sessionId)}`,
    window.location.origin,
  ).href;
}

/** Downloads a Host file session through the Server's download route. Browsers and native
 * download managers stream it to disk and resume it with ranges. */
export async function startHostDownload({
  daemonId,
  sessionId,
  fileName,
  report,
}: {
  daemonId: string;
  sessionId: string;
  fileName: string;
  report: PaneReport;
}) {
  const url = hostDownloadUrl(daemonId, sessionId);
  recordTelemetry("download.requested", { tags: { daemonId, downloadSession: sessionId } });
  // Check the route first: a download manager would save an error response as the file.
  let identity: string | null = null;
  const started = performance.now();
  try {
    identity = await probe(url);
  } catch (error) {
    recordTelemetry("download.probe", {
      durationMs: performance.now() - started,
      tags: { daemonId, downloadSession: sessionId, result: "failed" },
    });
    throw error;
  }
  recordTelemetry("download.probe", {
    durationMs: performance.now() - started,
    tags: { daemonId, downloadSession: sessionId, result: "ready" },
  });
  const environment = await nativeEnvironment().catch(() => null);
  if (environment?.platform === "android") {
    let item: Awaited<ReturnType<typeof startAndroidDownload>>;
    try {
      item = await startAndroidDownload({
        url,
        fileName,
        ...(identity ? { key: `${daemonId}:${identity}:${fileName}` } : {}),
      });
    } catch (error) {
      recordTelemetry("download.enqueue_failed", {
        tags: { daemonId, downloadSession: sessionId },
      });
      throw error;
    }
    recordTelemetry("download.enqueued", {
      tags: {
        ...downloadTags(item),
        result: item.reused ? "existing" : "registered",
      },
    });
    report.info(`${fileName}: ${downloadState(item)}`);
    return;
  }
  if (environment?.platform === "macos") {
    // The macOS WebView shows no download UI; the app reports when the file is saved.
    const { finished } = await watchDesktopDownload(url);
    clickDownload(url, fileName);
    report.info(localized("downloads.desktop.started", { fileName }));
    if (await finished) report.info(localized("downloads.desktop.saved", { fileName }));
    else report.error(localized("downloads.desktop.failed", { fileName }));
    return;
  }
  clickDownload(url, fileName);
}

async function probe(url: string) {
  const response = await serverFetch(url, { headers: { Range: "bytes=0-0" }, cache: "no-store" });
  // 416 is the answer for an empty file, which is still a valid download.
  if ([200, 206, 416].includes(response.status)) {
    await response.body?.cancel();
    return response.headers.get("ETag");
  }
  const text = await response.text().catch(() => "");
  let message = text;
  try {
    message = (JSON.parse(text) as { message?: string }).message ?? text;
  } catch {
    /* The download route answers in plain text. */
  }
  throw new Error(
    message || localized("downloads.desktop.startFailed", { status: response.status }),
  );
}

export function clickDownload(url: string, fileName: string) {
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
}
