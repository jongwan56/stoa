import { type Child, For, onCleanup, Show, signal } from "@stoa/view";
import { text } from "@/i18n/text";
import { Alert } from "@/ui/alert";
import { Button } from "@/ui/button";
import {
  activeDownload,
  createDownloadObserver,
  downloadState,
  downloadTags,
  readAndroidDownloads,
} from "../android-downloads";
import { UnencryptedNote } from "../e2e/disclosure";
import {
  type AndroidDownload,
  cancelAndroidDownload,
  dismissAndroidDownload,
  nativeEnvironment,
  startAndroidDownload,
} from "../native-bridge";
import { flushTelemetry, recordTelemetry } from "../telemetry";

export function AndroidDownloadStatus(props: { fixture?: boolean }): Child {
  const fixture = props.fixture ?? false;
  const items = signal<AndroidDownload[]>([]);
  const stalled = signal(new Set<string>());
  const error = signal("");
  const notice = signal("");
  const busy = signal(false);
  if (fixture) {
    items.set([
      {
        id: "1",
        url: "https://stoa.example.com/api/daemons/00000000-0000-0000-0000-000000000000/downloads/00000000-0000-0000-0000-000000000001",
        fileName: "example.apk",
        createdAt: Date.now(),
        status: 4,
        reason: 1,
        bytes: 0,
        total: 120800000,
      },
    ]);
  } else {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const observe = createDownloadObserver();
    let queryFailed = false;
    const poll = async () => {
      try {
        const downloads = await readAndroidDownloads();
        if (disposed) return;
        stalled.set(observe(downloads));
        items.set(downloads);
        error.set("");
        queryFailed = false;
      } catch {
        if (disposed) return;
        error.set(text("downloads.status.queryFailed"));
        if (!queryFailed) recordTelemetry("download.query_failed");
        queryFailed = true;
      }
      if (!disposed) timer = setTimeout(poll, 3000);
    };
    void nativeEnvironment()
      .then((environment) => {
        if (!disposed && environment?.platform === "android") void poll();
      })
      .catch(() => undefined);
    onCleanup(() => {
      disposed = true;
      clearTimeout(timer);
    });
  }
  const remove = (item: AndroidDownload) =>
    items.update((current) => current.filter((value) => value.id !== item.id));
  const control = async (item: AndroidDownload, retry: boolean) => {
    busy.set(true);
    try {
      if (!fixture) {
        await cancelAndroidDownload(item.id);
        if (retry)
          await startAndroidDownload({ url: item.url, fileName: item.fileName, key: item.key });
      }
      recordTelemetry(retry ? "download.retry" : "download.cancel", { tags: downloadTags(item) });
      remove(item);
      error.set("");
    } catch {
      error.set(
        retry ? text("downloads.status.retryFailed") : text("downloads.status.cancelFailed"),
      );
    } finally {
      busy.set(false);
    }
  };
  const sendDiagnostics = async () => {
    for (const item of items.peek()) {
      recordTelemetry("download.manual", {
        tags: downloadTags(item),
        values: { status: item.status, reason: item.reason, bytes: item.bytes, total: item.total },
      });
    }
    await flushTelemetry();
    notice.set(text("downloads.status.diagnosticsCollected"));
  };
  const dismiss = async (item: AndroidDownload) => {
    try {
      if (!fixture) await dismissAndroidDownload(item.id);
      remove(item);
    } catch {
      error.set(text("downloads.status.dismissFailed"));
    }
  };
  return (
    <Show when={() => items().length > 0 || error() !== ""}>
      <section
        aria-label={text("downloads.status.label")}
        data-slot="android-download-status"
        class="fixed right-3 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-50 max-h-[40vh] w-[min(24rem,calc(100vw-1.5rem))] overflow-auto rounded-xl border bg-surface-raised p-3 text-ui shadow-layer-popover"
      >
        <div class="flex items-center justify-between gap-2">
          <h2 class="font-medium">{text("downloads.status.title")}</h2>
          <Button size="sm" touch="grow" variant="ghost" onClick={() => void sendDiagnostics()}>
            {text("downloads.status.sendDiagnostics")}
          </Button>
        </div>
        <UnencryptedNote>{text("downloads.status.unencrypted")}</UnencryptedNote>
        <Show when={notice}>
          <p role="status" class="text-muted-foreground">
            {notice}
          </p>
        </Show>
        <Show when={error}>
          <Alert class="mt-2">{error}</Alert>
        </Show>
        <For each={items} keyBy={(item) => item.id}>
          {(item) => (
            <div class="mt-2 border-t pt-2">
              <p class="truncate">{() => item().fileName}</p>
              <p role="status" class="text-muted-foreground">
                {() => downloadState(item())}
                {() => (stalled().has(item().id) ? ` · ${text("downloads.status.stalled")}` : "")}
              </p>
              <div class="mt-1 flex gap-2">
                {() =>
                  activeDownload(item()) ? (
                    <Button
                      size="sm"
                      touch="grow"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void control(item(), false)}
                    >
                      {text("downloads.status.cancel")}
                    </Button>
                  ) : (
                    <>
                      {item().status === 16 ? (
                        <Button
                          size="sm"
                          touch="grow"
                          disabled={busy}
                          onClick={() => void control(item(), true)}
                        >
                          {text("downloads.status.retry")}
                        </Button>
                      ) : null}
                      <Button
                        size="sm"
                        touch="grow"
                        variant="outline"
                        onClick={() => void dismiss(item())}
                      >
                        {text("downloads.status.dismiss")}
                      </Button>
                    </>
                  )
                }
              </div>
            </div>
          )}
        </For>
      </section>
    </Show>
  );
}
