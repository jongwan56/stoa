/**
 * A work Pane's surface: a file, the file explorer or a new agent's draft, over a channel of its
 * own to the Host, so it stays when the conversation that opened it closes. It says when it is
 * connecting or the channel failed, takes the Pane header's file actions (download, open, reveal)
 * and draws PDFs itself.
 */

import { agentText } from "@stoa/agent-core/agent-text";
import { explorerLocation, hostFileRead } from "@stoa/agent-core/host-file-location";
import { absoluteEntryPath } from "@stoa/agent-core/local-file-path";
import { toErrorMessage } from "@stoa/agent-core/request-error";
import { AgentTextSchema } from "@stoa/agent-protocol/pane-envelope";
import {
  type Accessor,
  type Child,
  computed,
  effect,
  type MaybeAccessor,
  onCleanup,
  read,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import {
  ConversationController,
  type PaneReport,
  type WorkFilePreview,
  WorkScreen,
  type WorkScreenTarget,
} from "@/agent";
import { ZoomableImage } from "@/agent/display/zoomable-viewport";
import { createToasts } from "@/agent/shell/toast";
import { text } from "@/i18n/text";
import { Alert } from "@/ui/alert";
import { mutationActivity } from "@/ui/app-context";
import { openAgentSocket } from "../agent-direct";
import { type AgentPaneCommand, agentPaneCommands } from "../agent-pane-commands";
import { uploadAttachment } from "../agent-upload";
import { AgentWorkConnection } from "../agent-work-connection";
import { forgetPreview, openPreviewImage, previewSession, rememberPreview } from "../e2e/preview";
import { hostDownloadUrl, installLocalFileOpener, startHostDownload } from "../host-files";
import { registerPaneDaemon } from "../host-preview";
import { isHtmlBrowserTarget } from "../html-file-target";
import { isLocalPreviewImageFile } from "../image-file";
import { mediaFileInfo } from "../media-file";
import {
  canOpenHostFiles,
  canStreamLocalHostMedia,
  canStreamLocalHostPreview,
  closeLocalHostMedia,
  hasLocalPreviewForDaemon,
  isDesktopShell,
  LOCAL_IMAGE_MAX_BYTES,
  openHostFile,
  openLocalHostMedia,
  readLocalHostMediaRange,
} from "../native-bridge";
import { isPdfFile } from "../pdf-file";
import { AgentLaunch } from "./agent-launch";
import { HostPreviewSurface } from "./host-preview-surface";
import { MediaFilePreview } from "./media-file-preview";
import { PdfPreviewLoader } from "./pdf-preview-loader";
import { SessionPicker } from "./session-picker";

// the Host's reveal menus in these Panes open files through the Desktop app, when it can.
void installLocalFileOpener();

export interface AgentWorkSurfaceProps {
  paneId: string;
  daemonId?: MaybeAccessor<string | undefined>;
  provider: string;
  cwd: string;
  target: MaybeAccessor<WorkScreenTarget>;
  onOpenChanges?: () => void;
  onOpen: (target: WorkScreenTarget, cwd: string) => Promise<void>;
  onClose?: (options?: { discard?: boolean }) => Promise<void> | void;
  onConnectionChange?: (ready: boolean) => void;
  connectSocket?: typeof openAgentSocket;
  /** This Pane is the focused Pane of its Tab, which takes the screen's keys such as find. */
  focused?: MaybeAccessor<boolean>;
  embeddedPreview?: Accessor<boolean>;
  previewApi?: Parameters<typeof HostPreviewSurface>[0]["previewApi"];
  onNativeFocus?(): void;
  hostName?: Accessor<string | undefined>;
}

/** The destination Pane owns its connection; the originating conversation may close. */
export function AgentWorkSurface(props: AgentWorkSurfaceProps): Child {
  const { paneId, provider, cwd } = props;
  const connectSocket = props.connectSocket ?? openAgentSocket;
  const mutations = mutationActivity();
  const daemonId = computed(() => read(props.daemonId));
  const controller = new ConversationController(paneId, provider);
  onCleanup(registerPaneDaemon(controller.serverId, () => untrack(daemonId), props.paneId));
  // The Host offers a draft only its Pane's provider, so the composer must not start from the
  // user's last provider elsewhere. Forks carry their own setup.
  const screen = computed<WorkScreenTarget>(() => {
    const target = read(props.target);
    return target.kind === "draft" && !target.setup
      ? {
          ...target,
          setup: {
            provider,
            cwd,
            modeId: null,
            model: null,
            thinkingOptionId: null,
            providerOptions: {},
          },
        }
      : target;
  });
  /** The stored sessions an agent command typed in a Terminal asked to choose from. */
  const resuming = computed(() => {
    const target = screen();
    return target.kind === "draft" ? (target.resume ?? null) : null;
  });
  /** Why the agent a command typed in this Pane's Terminal did not start, once the Host says. */
  const launchFailed = signal<string | null>(null);
  /** That agent is still starting: the Host turns the Pane into it once its session runs. */
  const launching = computed(() => {
    const target = screen();
    return target.kind === "draft" && target.launching === true && launchFailed() === null;
  });
  /** The Pane's alert: a channel or request error, else why its agent did not start, which a
   * reconnect does not clear. */
  const alert = computed(() => error() ?? launchFailed());
  const browserFile = computed(() => {
    const target = screen();
    return isHtmlBrowserTarget(target)
      ? absoluteEntryPath({ workspaceRoot: cwd, entryPath: target.path })
      : null;
  });
  const loaded = signal(false);
  const connected = signal(false);
  const error = signal<string | null>(null);
  const notify = (cause: unknown) => error.set(toErrorMessage(cause));
  /** The Pane's own toasts, for the header's file actions. */
  const toasts = createToasts();
  const report: PaneReport = {
    info: (message) => {
      if (untrack(loaded)) toasts.api.show(message, { tone: "info" });
    },
    error: (cause) => (untrack(loaded) ? toasts.api.error(cause) : notify(cause)),
  };
  let channel: AgentWorkConnection | null = null;
  const connection = () => {
    if (!channel) throw new Error(text("common.errors.hostRequired"));
    return channel;
  };
  const prepareDownload = async (token: string) => {
    const session = (await connection()
      .call("fileDownload", [token])
      .catch((reason: unknown) => {
        if (toErrorMessage(reason).includes("Unsupported workspace operation"))
          throw new Error(text("connection.files.updateHostToDownload"));
        throw reason;
      })) as
      | {
          sessionId?: string;
          fileName?: string;
          previewKey?: string;
          size?: number;
          mimeType?: string;
        }
      | undefined;
    if (!session?.sessionId) throw new Error(text("connection.files.downloadNotPrepared"));
    return { ...session, sessionId: session.sessionId };
  };
  const fileTarget = () => {
    const target = screen();
    return target.kind === "file" ? hostFileRead(target.path, cwd) : null;
  };
  const fileUrl = async (file: ReturnType<typeof fileTarget>) => {
    const daemon = daemonId();
    if (!daemon) throw new Error(text("common.errors.hostRequired"));
    if (!file) throw new Error(text("connection.files.locationUnknown"));
    const response = await controller.client.requestDownloadToken(file.cwd, file.path, true);
    if (response.error || !response.token)
      throw new Error(response.error ?? text("connection.files.pdfFailed"));
    const session = await prepareDownload(response.token);
    const url = hostDownloadUrl(daemon, session.sessionId);
    rememberPreview(url, session);
    return url;
  };
  const downloadCurrentFile = () => {
    const file = untrack(fileTarget);
    if (!file) return report.error(text("connection.files.locationUnknown"));
    void controller.downloadFile(file.cwd, file.path, report).catch(report.error);
  };
  const renderUnsupportedFile = (file: Accessor<WorkFilePreview>) => {
    const target = untrack(fileTarget);
    const getUrl = () => fileUrl(target);
    const initial = untrack(file);
    const openLocalHandle = async (scope: "media" | "preview") => {
      if (!target || !isDesktopShell()) return null;
      const daemon = untrack(daemonId);
      const supported =
        scope === "media"
          ? await canStreamLocalHostMedia(daemon)
          : await canStreamLocalHostPreview(daemon);
      if (!supported) return null;
      const handle = await openLocalHostMedia({ cwd: target.cwd, path: target.path });
      let closed = false;
      return {
        ...handle,
        release() {
          if (closed) return;
          closed = true;
          void closeLocalHostMedia(handle.token).catch(() => undefined);
        },
      };
    };
    if (isPdfFile(initial)) {
      const openLocalPdf =
        target && isDesktopShell()
          ? async () => {
              const handle = await openLocalHandle("preview");
              if (!handle) return null;
              if (typeof handle.size !== "number") {
                handle.release();
                throw new Error(text("connection.files.pdfFailed"));
              }
              return {
                size: handle.size,
                readRange(begin: number, end: number, signal?: AbortSignal) {
                  return readLocalHostMediaRange({
                    token: handle.token,
                    start: begin,
                    end,
                    signal,
                  });
                },
                release: handle.release,
              };
            }
          : undefined;
      return <PdfPreviewLoader file={file} getUrl={() => getUrl} openLocalPdf={openLocalPdf} />;
    }
    const media = mediaFileInfo(initial);
    if (media) {
      const openLocalMedia =
        target && isDesktopShell()
          ? async () => {
              const handle = await openLocalHandle("media");
              return handle ? { url: handle.url, release: handle.release } : null;
            }
          : undefined;
      return (
        <MediaFilePreview
          file={file}
          media={media}
          getUrl={getUrl}
          openLocalMedia={openLocalMedia}
          onDownload={downloadCurrentFile}
        />
      );
    }
    const isImage =
      initial.mimeType.startsWith("image/") ||
      (Boolean(target) &&
        hasLocalPreviewForDaemon(untrack(daemonId)) &&
        isLocalPreviewImageFile(initial));
    if (isImage) {
      const image = signal<string | null>(null);
      const problem = signal<string | null>(null);
      let activeRelease: (() => void) | null = null;
      let imageRun = 0;
      effect(() => {
        file();
        const run = ++imageRun;
        const abort = new AbortController();
        let blob: string | undefined;
        let localRelease: (() => void) | undefined;
        activeRelease = null;
        image.set(null);
        problem.set(null);
        void (async () => {
          const local = await openLocalHandle("preview");
          if (abort.signal.aborted || run !== imageRun) {
            local?.release();
            return;
          }
          if (local) {
            if (typeof local.size === "number" && local.size > LOCAL_IMAGE_MAX_BYTES) {
              local.release();
              problem.set(text("connection.files.imageTooLarge"));
              return;
            }
            localRelease = local.release;
            activeRelease = local.release;
            image.set(local.url);
            return;
          }
          const url = await getUrl();
          if (abort.signal.aborted || run !== imageRun) {
            forgetPreview(url);
            return;
          }
          const session = previewSession(url);
          if (!session) throw new Error(text("connection.files.noSealedPreview"));
          blob = await openPreviewImage(url, session, abort.signal);
          if (abort.signal.aborted || run !== imageRun) URL.revokeObjectURL(blob);
          else {
            const activeBlob = blob;
            activeRelease = () => {
              URL.revokeObjectURL(activeBlob);
              blob = undefined;
            };
            image.set(activeBlob);
          }
        })().catch((error: unknown) => {
          if (!abort.signal.aborted && run === imageRun) problem.set(toErrorMessage(error));
        });
        onCleanup(() => {
          abort.abort();
          activeRelease = null;
          localRelease?.();
          if (blob) URL.revokeObjectURL(blob);
        });
      });
      return (
        <div class="flex min-h-0 flex-1 flex-col">
          <Show
            when={image}
            fallback={
              <p role="status">{() => problem() ?? text("connection.files.openingImagePreview")}</p>
            }
          >
            {(url) => {
              const expectedRun = imageRun;
              return (
                <ZoomableImage
                  uri={url()}
                  testID="image-file-preview"
                  onError={() => {
                    if (expectedRun !== imageRun) return;
                    activeRelease?.();
                    activeRelease = null;
                    image.set(null);
                    problem.set(text("connection.files.imagePreviewFailed"));
                  }}
                />
              );
            }}
          </Show>
        </div>
      );
    }
    return null;
  };

  controller.connect({
    call: (method, args) => connection().call(method, args),
    openFile: (path, options) => {
      if (options?.directory) {
        const destination = explorerLocation(cwd, path);
        const target: WorkScreenTarget = destination.path
          ? { kind: "files", path: destination.path }
          : { kind: "files" };
        void props.onOpen(target, destination.cwd).catch(notify);
        return;
      }
      void props.onOpen({ kind: "file", path, ...options }, cwd).catch(notify);
    },
    openScreen: (target) => props.onOpen(target, cwd),
    openChanges: () => {
      if (props.onOpenChanges) props.onOpenChanges();
      else error.set(text("common.errors.gitPaneUnavailable"));
    },
    openSubagent: async () => {
      throw new Error(text("connection.openSubagentFromParent"));
    },
    uploadFile: (input) =>
      uploadAttachment(
        {
          whenReady: (signal) => connection().whenReady(signal),
          send: (command, signal) => connection().command(command, signal),
        },
        input,
      ),
    downloadFile: async ({ token, fileName, report: progress }) => {
      const daemon = daemonId();
      if (!daemon) throw new Error(text("common.errors.hostRequired"));
      const session = await prepareDownload(token);
      await startHostDownload({
        daemonId: daemon,
        sessionId: session.sessionId,
        fileName: session.fileName ?? fileName,
        report: progress,
      });
    },
    // The draft composer owns its draft store.
    notify,
  });
  controller.setCwd(cwd);

  // Another Host or another kind of screen gets a channel of its own.
  const kind = computed(() => screen().kind);
  effect(() => {
    const daemon = daemonId();
    const screenKind = kind();
    untrack(() => {
      const owner = new AgentWorkConnection({
        paneId,
        daemonId: daemon,
        provider,
        kind: screenKind,
        connectSocket,
        connected: (ready) => {
          controller.setWorkspaceConnected(ready);
          connected.set(ready);
          if (ready) {
            controller.setWorkspaceFeatures({
              fsEntryOps: true,
              fsEntryDuplicate: true,
              workspaceFileEditing: true,
            });
            loaded.set(true);
            error.set(null);
          }
          props.onConnectionChange?.(ready);
        },
        message: (message) => {
          const failed = launchFailure(message);
          if (failed === null) controller.deliverWorkspaceMessage(message);
          else launchFailed.set(failed);
        },
        error: notify,
        replaced: () => void mutations.reload(),
      });
      channel = owner;
      controller.setWorkspaceConnected(false);
      owner.start();
      onCleanup(() => {
        owner.close();
        channel = null;
      });
    });
  });
  // A failure before this channel opened reaches it as the Host's answer, a later one as a message.
  effect(() => {
    if (!connected() || !untrack(launching)) return;
    let current = true;
    void connection()
      .call("launchStatus", [])
      .then((status) => {
        const failed = (status as { failed: string | null }).failed;
        if (current && failed !== null) launchFailed.set(failed);
      })
      // A Host that cannot say, such as one older than this page, leaves the draft to its composer.
      .catch((cause: unknown) => {
        if (current) launchFailed.set(toErrorMessage(cause));
      });
    onCleanup(() => {
      current = false;
    });
  });
  effect(() => {
    const daemon = daemonId();
    let current = true;
    void canOpenHostFiles(daemon).then((local) => {
      if (current) controller.setLocalHost(local);
    });
    onCleanup(() => {
      current = false;
    });
  });
  agentPaneCommands(
    paneId,
    (command: AgentPaneCommand) => {
      const target = untrack(screen);
      if (target.kind === "draft" || command === "search") return;
      const path = target.path ?? ".";
      if (command === "download") {
        if (target.kind !== "file") return;
        const file = untrack(fileTarget);
        if (!file) return report.error(text("connection.files.locationUnknown"));
        void controller.downloadFile(file.cwd, file.path, report).catch(report.error);
        return;
      }
      void openHostFile({ cwd, path, reveal: command === "reveal" })
        .then((result) => {
          if (command === "open" && result === "revealed")
            report.info(text("common.files.executableRevealed"));
        })
        .catch(report.error);
    },
    (command) => command !== "download" || connected(),
  );
  // The channel closes first, then the controller goes.
  onCleanup(() => controller.dispose());

  return (
    <div class="flex min-h-0 min-w-0 flex-1 flex-col bg-surface">
      <Show when={alert}>
        <div class="flex shrink-0 px-[var(--spacing-content-gutter)] pt-2 @max-[520px]:px-[var(--spacing-compact-gutter)]">
          <Alert class="mx-auto w-full max-w-[var(--container-composer)]">{alert}</Alert>
        </div>
      </Show>
      {/* A failed start leaves the Pane a draft of the same agent, with why above it. */}
      <Show
        when={launching}
        fallback={
          <Show
            when={loaded}
            fallback={
              <div role="status" class="m-auto p-4">
                {text("connection.connectingHost")}
              </div>
            }
          >
            <Show
              when={browserFile}
              fallback={
                // Choosing a session turns the Pane into its Agent, as a draft's first message does.
                <Show
                  when={resuming}
                  fallback={
                    <WorkScreen
                      controller={controller}
                      cwd={cwd}
                      target={screen}
                      focused={() => read(props.focused) ?? true}
                      toasts={toasts}
                      closePane={props.onClose}
                      renderUnsupportedFile={renderUnsupportedFile}
                    />
                  }
                >
                  {(request) => (
                    <SessionPicker
                      provider={provider}
                      cwd={cwd}
                      request={untrack(request)}
                      call={(method, args) => connection().call(method, args)}
                    />
                  )}
                </Show>
              }
            >
              {(path) => (
                <HostPreviewSurface
                  address={path()}
                  paneId={props.embeddedPreview ? paneId : undefined}
                  daemonId={() => daemonId() ?? ""}
                  hostName={props.hostName ?? (() => undefined)}
                  online={connected}
                  embedded={props.embeddedPreview ?? (() => false)}
                  previewApi={props.previewApi}
                  onNativeFocus={props.onNativeFocus}
                  files={{
                    cwd,
                    client: controller.client,
                    openSource: (path) => props.onOpen({ kind: "file", path, view: "source" }, cwd),
                  }}
                />
              )}
            </Show>
          </Show>
        }
      >
        <AgentLaunch provider={provider} cwd={cwd} />
      </Show>
    </div>
  );
}

/** The reason in the Host's message that the agent this Pane started did not start, if it is one. */
function launchFailure(message: unknown): string | null {
  const launch = message as {
    type?: unknown;
    payload?: { message?: unknown; messageText?: unknown };
  } | null;
  if (launch?.type !== "launch.failed" || typeof launch.payload?.message !== "string") return null;
  // A Host sentence reads in this page's language.
  return agentText(AgentTextSchema.parse(launch.payload.messageText), launch.payload.message);
}
