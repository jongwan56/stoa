import { fileSizeLabel } from "@stoa/agent-core/file-formats";
import { toErrorMessage } from "@stoa/agent-core/request-error";
import { type Accessor, type Child, effect, onCleanup, signal, untrack } from "@stoa/view";
import type { WorkFilePreview } from "@/agent";
import { text } from "@/i18n/text";
import { Button } from "@/ui/button";
import { Download, Film, Music2, Play, RotateCw, X } from "@/ui/icons";
import { UnencryptedNote } from "../e2e/disclosure";
import { openPreviewMedia } from "../e2e/media-preview";
import { forgetPreview, previewSession } from "../e2e/preview";
import { MEDIA_AUTO_LOAD_BYTES, MEDIA_MAX_BYTES, type MediaFileInfo } from "../media-file";

export interface LocalMediaPreviewHandle {
  url: string;
  release(): void;
}

export interface MediaFilePreviewProps {
  file: Accessor<WorkFilePreview>;
  media: MediaFileInfo;
  getUrl: () => Promise<string>;
  onDownload: () => void;
  /**
   * When present (same-machine Desktop app), resolves a direct disk-backed media URL bypassing
   * remote E2E transfer, the 20 MiB confirmation prompt and the 500 MiB size cap. Returns `null`
   * when direct local streaming does not apply.
   */
  openLocalMedia?: () => Promise<LocalMediaPreviewHandle | null>;
  /** Optional override for tests. */
  loadMedia?: typeof openPreviewMedia;
}

type MediaState =
  | { kind: "resolving" }
  | { kind: "tooLarge" }
  | { kind: "prompt" }
  | { kind: "loading" }
  | { kind: "ready"; url: string; source: "local" | "remote"; run: number; playbackError: boolean }
  | { kind: "error"; message: string };

function baseName(path: string): string {
  return path.split(/[\\/]/).at(-1) || path;
}

function isAbortError(cause: unknown): boolean {
  return cause instanceof DOMException && cause.name === "AbortError";
}

/**
 * In-Stoa video and audio preview. On the same-machine Desktop app, streams directly from disk
 * via the local `stoa-media` protocol without size limits or Server transfer. On remote clients,
 * decrypts sealed E2E download sessions into OPFS (auto-loading up to 20 MiB, asking up to
 * 500 MiB, or up to 100 MiB in memory when OPFS is unavailable).
 */
export function MediaFilePreview(props: MediaFilePreviewProps): Child {
  const loadMedia = props.loadMedia ?? openPreviewMedia;
  const state = signal<MediaState>({ kind: "prompt" });
  const knownSize = signal(untrack(props.file).size);
  const progress = signal({ loadedBytes: 0, totalBytes: 0 });
  let controller: AbortController | null = null;
  let activeLoaded: { release(): void } | null = null;
  let generation = 0;

  const releaseActive = () => {
    controller?.abort();
    controller = null;
    activeLoaded?.release();
    activeLoaded = null;
  };

  const startRemoteLoad = (automatic: boolean) => {
    const size = untrack(knownSize);
    if (size > MEDIA_MAX_BYTES) {
      state.set({ kind: "tooLarge" });
      return;
    }
    releaseActive();
    const run = ++generation;
    const abort = new AbortController();
    controller = abort;
    progress.set({ loadedBytes: 0, totalBytes: size });
    state.set({ kind: "loading" });

    void props
      .getUrl()
      .then(async (url) => {
        if (abort.signal.aborted || run !== generation) {
          forgetPreview(url);
          return;
        }
        const session = previewSession(url);
        if (!session) throw new Error(text("previews.media.noSession"));
        knownSize.set(session.size);
        if (session.size > MEDIA_MAX_BYTES) {
          forgetPreview(url);
          state.set({ kind: "tooLarge" });
          return;
        }
        // Recheck against the Daemon's fresh session size so a growing file cannot skip confirmation.
        if (automatic && session.size > MEDIA_AUTO_LOAD_BYTES) {
          forgetPreview(url);
          state.set({ kind: "prompt" });
          return;
        }
        progress.set({ loadedBytes: 0, totalBytes: session.size });
        const loaded = await loadMedia({
          url,
          session,
          mimeType: props.media.mimeType,
          signal: abort.signal,
          onProgress: ({ loadedBytes, totalBytes }) => {
            if (!abort.signal.aborted && run === generation) {
              progress.set({ loadedBytes, totalBytes });
            }
          },
        });
        if (abort.signal.aborted || run !== generation) {
          loaded.release();
          return;
        }
        activeLoaded = loaded;
        state.set({ kind: "ready", url: loaded.url, source: "remote", run, playbackError: false });
      })
      .catch((cause: unknown) => {
        if (run !== generation) return;
        if (abort.signal.aborted || isAbortError(cause)) {
          state.set({ kind: "prompt" });
          return;
        }
        state.set({ kind: "error", message: toErrorMessage(cause) });
      });
  };

  const enterRemoteFlow = (size: number, automatic: boolean) => {
    if (size > MEDIA_MAX_BYTES) {
      state.set({ kind: "tooLarge" });
    } else if (automatic && size > MEDIA_AUTO_LOAD_BYTES) {
      state.set({ kind: "prompt" });
    } else {
      startRemoteLoad(automatic);
    }
  };

  const openMedia = (size: number, automatic: boolean) => {
    releaseActive();
    const run = ++generation;
    if (!props.openLocalMedia) {
      enterRemoteFlow(size, automatic);
      return;
    }
    state.set({ kind: "resolving" });
    void props
      .openLocalMedia()
      .then((local) => {
        if (run !== generation) {
          local?.release();
          return;
        }
        if (local) {
          activeLoaded = local;
          state.set({ kind: "ready", url: local.url, source: "local", run, playbackError: false });
          return;
        }
        enterRemoteFlow(size, automatic);
      })
      .catch((cause: unknown) => {
        if (run !== generation) return;
        state.set({ kind: "error", message: toErrorMessage(cause) });
      });
  };

  const cancelLoad = () => {
    controller?.abort();
    controller = null;
    state.set({ kind: "prompt" });
  };

  const handlePlaybackError = (expectedRun: number) => {
    if (expectedRun !== generation) return;
    const current = untrack(state);
    if (current.kind !== "ready" || current.run !== expectedRun || current.playbackError) return;
    releaseActive();
    state.set({ ...current, playbackError: true });
  };

  effect(() => {
    const current = props.file();
    untrack(() => {
      knownSize.set(current.size);
      openMedia(current.size, true);
    });
  });

  onCleanup(() => {
    generation += 1;
    releaseActive();
  });

  const mediaIcon = () =>
    props.media.kind === "video" ? (
      <Film class="size-8 text-muted-foreground" />
    ) : (
      <Music2 class="size-8 text-muted-foreground" />
    );

  const downloadDisclosure = () => (
    <UnencryptedNote>{text("downloads.status.unencrypted")}</UnencryptedNote>
  );

  return (
    <div
      data-testid="media-file-preview"
      class="flex min-h-0 flex-1 flex-col items-center justify-center p-4"
    >
      {() => {
        const now = state();
        const file = untrack(props.file);
        const name = baseName(file.path);
        const sizeText = () => fileSizeLabel(knownSize());

        switch (now.kind) {
          case "resolving":
            return null;

          case "tooLarge":
            return (
              <div class="grid max-w-md justify-items-center gap-3 text-center">
                {mediaIcon()}
                <p class="text-ui text-muted-foreground">{text("previews.media.tooLarge")}</p>
                <p class="text-meta text-muted-foreground">{sizeText}</p>
                <Button variant="outline" onClick={props.onDownload}>
                  <Download class="size-4" />
                  {text("previews.media.download")}
                </Button>
                {downloadDisclosure()}
              </div>
            );

          case "prompt":
            return (
              <div class="grid max-w-md justify-items-center gap-3 text-center">
                {mediaIcon()}
                <p class="text-ui font-medium text-foreground [overflow-wrap:anywhere]">{name}</p>
                <p class="text-meta text-muted-foreground">
                  {() => text("previews.media.promptDescription", { size: sizeText() })}
                </p>
                <div class="flex flex-wrap justify-center gap-2">
                  <Button variant="default" onClick={() => startRemoteLoad(false)}>
                    <Play class="size-4" />
                    {text("previews.media.loadAndPlay")}
                  </Button>
                  <Button variant="outline" onClick={props.onDownload}>
                    <Download class="size-4" />
                    {text("previews.media.download")}
                  </Button>
                </div>
                {downloadDisclosure()}
              </div>
            );

          case "loading": {
            const percent = () => {
              const { loadedBytes, totalBytes } = progress();
              return totalBytes > 0
                ? Math.min(100, Math.round((loadedBytes / totalBytes) * 100))
                : 0;
            };
            return (
              <div class="grid w-full max-w-sm justify-items-center gap-3 text-center">
                {mediaIcon()}
                <p role="status" class="text-ui text-foreground">
                  {text(
                    props.media.kind === "video"
                      ? "previews.media.loadingVideo"
                      : "previews.media.loadingAudio",
                  )}
                </p>
                <div
                  role="progressbar"
                  aria-label={text("previews.media.loadingProgress")}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={percent}
                  class="h-2 w-full overflow-hidden rounded-full bg-surface-muted"
                >
                  <div
                    class="h-full bg-primary transition-[width] duration-fast ease-standard"
                    style={() => ({ width: `${percent()}%` })}
                  />
                </div>
                <p class="font-mono text-meta text-muted-foreground">
                  {() => {
                    const { loadedBytes, totalBytes } = progress();
                    return totalBytes > 0
                      ? `${fileSizeLabel(loadedBytes)} / ${fileSizeLabel(totalBytes)}`
                      : sizeText();
                  }}
                </p>
                <Button variant="outline" size="sm" onClick={cancelLoad}>
                  <X class="size-4" />
                  {text("previews.media.cancel")}
                </Button>
              </div>
            );
          }

          case "error":
            return (
              <div class="grid max-w-md justify-items-center gap-3 text-center">
                {mediaIcon()}
                <p class="text-ui text-destructive [overflow-wrap:anywhere]">{now.message}</p>
                <div class="flex flex-wrap justify-center gap-2">
                  <Button variant="outline" onClick={() => openMedia(untrack(knownSize), false)}>
                    <RotateCw class="size-4" />
                    {text("previews.media.retry")}
                  </Button>
                  <Button variant="outline" onClick={props.onDownload}>
                    <Download class="size-4" />
                    {text("previews.media.download")}
                  </Button>
                </div>
                {downloadDisclosure()}
              </div>
            );

          case "ready":
            if (now.playbackError) {
              return (
                <div class="grid max-w-md justify-items-center gap-3 text-center">
                  {mediaIcon()}
                  <p class="text-ui text-muted-foreground">
                    {text("previews.media.unsupportedCodec")}
                  </p>
                  <p class="text-meta text-muted-foreground">{sizeText}</p>
                  <Button variant="outline" onClick={props.onDownload}>
                    <Download class="size-4" />
                    {text("previews.media.download")}
                  </Button>
                  {downloadDisclosure()}
                </div>
              );
            }
            if (props.media.kind === "video") {
              return (
                <div class="flex min-h-0 w-full flex-1 items-center justify-center">
                  {/* biome-ignore lint/a11y/useMediaCaption: workspace video files have no caption track */}
                  <video
                    data-testid="video-file-preview"
                    aria-label={name}
                    controls
                    playsInline
                    preload={now.source === "local" ? "metadata" : "auto"}
                    src={now.url}
                    class="max-h-full max-w-full rounded-md bg-background"
                    onError={() => handlePlaybackError(now.run)}
                  />
                </div>
              );
            }
            return (
              <div class="flex w-full max-w-md flex-col items-center gap-4 rounded-xl bg-surface-muted p-6">
                <Music2 class="size-10 text-muted-foreground" />
                <div class="grid justify-items-center gap-1 text-center">
                  <p class="text-ui font-medium text-foreground [overflow-wrap:anywhere]">{name}</p>
                  <p class="text-meta text-muted-foreground">{sizeText}</p>
                </div>
                {/* biome-ignore lint/a11y/useMediaCaption: workspace audio files have no caption track */}
                <audio
                  data-testid="audio-file-preview"
                  aria-label={name}
                  controls
                  preload={now.source === "local" ? "metadata" : "auto"}
                  src={now.url}
                  class="w-full"
                  onError={() => handlePlaybackError(now.run)}
                />
              </div>
            );
        }
      }}
    </div>
  );
}
