import { delimiterForExtension } from "@stoa/agent-core/delimited-table";
import { appActivelyVisible } from "@stoa/agent-core/document-focus";
import { followFile, type PaneFile } from "@stoa/agent-core/file-access";
import { downloadHostFile } from "@stoa/agent-core/file-download";
import { fileSizeLabel } from "@stoa/agent-core/file-formats";
import type { FileHandle, FileStat } from "@stoa/agent-core/file-handle";
import { type FileLocation, hostFileRead } from "@stoa/agent-core/host-file-location";
import { text } from "@stoa/agent-core/i18n/text";
import { absoluteEntryPath } from "@stoa/agent-core/local-file-path";
import { hostFileHandle } from "@stoa/agent-core/native-file-session";
import type { PaneModel } from "@stoa/agent-core/pane-model";
import type { Toaster } from "@stoa/agent-core/toast";
import { type Accessor, type Child, computed, untrack } from "@stoa/view";
import { Download } from "@/ui/icons";
import { surfaceActive } from "@/ui/surface";
import { Button } from "../controls/button";
import { ZoomableImage } from "../display/zoomable-viewport";
import { markUnsavedFileWrites } from "../panels/pending-file-writes";
import { FilePanelLoading } from "./loading";
import { FileMarkdownPreview } from "./previews";
import { DelimitedTableView } from "./table-panel";
import { TextFilePanel, type TextPreviewContext } from "./text-panel";

/** A file the Pane has no panel for, as a caller that previews it (a PDF) is given it. */
export type FilePreviewRequest = {
  path: string;
  mimeType: string;
  size: number;
  modifiedAt: string;
  revision?: string;
};

export interface FilePaneProps {
  model: PaneModel;
  toast: Toaster;
  /** The Pane's address, under which its unsaved edits are known while Stoa asks to close it. */
  serverId: string;
  workspaceId: string;
  tabId: string;
  workspaceRoot: string;
  location: FileLocation;
  /** The Pane is the focused Pane of the visible Tab, so it takes the find shortcut. */
  interactive: boolean;
  /** Opens a workspace file in a file Pane, as a Markdown preview's link asks. */
  openFile(location: FileLocation): void;
  /** Closes this file Pane, e.g. from Vim `:q`, `:q!`, `:wq` or `:x`. */
  closePane?(options?: { discard?: boolean }): Promise<void> | void;
  /**
   * Draws a file the Pane has no panel for, given its latest version, or returns null to leave it
   * to the Pane, which offers to download it.
   */
  renderUnsupportedFile?(file: Accessor<FilePreviewRequest>): Child;
}

type Panel = "image" | "markdown" | "table" | "text";

const PICTURES = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg"]);
const MARKDOWN = new Set(["md", "markdown"]);

/** The panel for a file of `kind` named with `extension`; none for one the Pane cannot show. */
function panelFor(kind: FileStat["kind"], extension: string): Panel | null {
  if (kind === "image") return PICTURES.has(extension) ? "image" : null;
  if (kind !== "text") return null;
  if (MARKDOWN.has(extension)) return "markdown";
  if (delimiterForExtension(extension)) return "table";
  return "text";
}

const CENTERED = "grid flex-1 place-content-center justify-items-center gap-3 p-4";

/** The file cannot be shown: why, and a way to look again where there is one. */
function Unavailable(props: { message: Child; retry?(): void }): Child {
  return (
    <div class={CENTERED}>
      <p class="text-center text-ui text-destructive">{props.message}</p>
      {props.retry ? (
        <Button variant="outline" onPress={props.retry}>
          {text("common.actions.retry")}
        </Button>
      ) : null}
    </div>
  );
}

/** A file with no preview: that it has none, its size, and a download. */
function DownloadInstead(props: { size: Accessor<number>; download(): void }): Child {
  return (
    <div class={CENTERED}>
      <p class="text-center text-ui text-muted-foreground">
        {text("panels.file.binaryPreviewUnavailable")}
      </p>
      <p class="text-center text-ui text-muted-foreground">{() => fileSizeLabel(props.size())}</p>
      <Button
        variant="outline"
        leftIcon={(size) => <Download size={size} color="currentColor" />}
        onPress={() => props.download()}
      >
        {text("workspace.fileActions.download")}
      </Button>
    </div>
  );
}

/** A picture file, at its latest version, in the zoom and pan view. */
function ImageFile(props: { file: PaneFile }): Child {
  const reading = followFile(props.file, (file) => file.previewUrl());
  const shown = computed(() => {
    const now = reading();
    return now.status === "ready" ? now.value : now.status;
  });
  return () => {
    const now = shown();
    if (now === "loading") return <FilePanelLoading />;
    return untrack(() => {
      const failed = reading();
      if (failed.status === "failed") return <Unavailable message={failed.error.message} />;
      return <ZoomableImage uri={now} testID="image-file-preview" />;
    });
  };
}

/** Which state the Pane shows; a new handle or panel draws it anew. */
type Shown =
  | { kind: "offline" | "loading" | "failed" }
  | { kind: "panel"; handle: FileHandle; panel: Panel }
  | { kind: "other"; handle: FileHandle };

function sameShown(a: Shown, b: Shown) {
  if (a.kind !== b.kind) return false;
  if (a.kind === "panel" && b.kind === "panel") return a.handle === b.handle && a.panel === b.panel;
  if (a.kind === "other" && b.kind === "other") return a.handle === b.handle;
  return true;
}

/**
 * A file Pane: it follows its file on the Host while the Pane is on screen and the app in front,
 * and shows it in the panel its kind and name call for (Markdown, a picture, or text). It
 * says when the Host is not connected, while it reads, and when the file is missing or failed
 * (with a retry). A file with no panel goes to `renderUnsupportedFile`, or is offered for download
 * with its size.
 */
export function FilePane(props: Accessor<FilePaneProps>): Child {
  const { model, toast } = untrack(props);
  const active = surfaceActive();
  const root = computed(() => props().workspaceRoot.trim());
  const path = computed(() => props().location.path.trim());
  const target = computed(() => (path() ? hostFileRead(path(), root()) : null), {
    equals: (a, b) => a === b || (a?.cwd === b?.cwd && a?.path === b?.path),
  });
  const absolutePath = computed(() =>
    absoluteEntryPath({ workspaceRoot: root(), entryPath: path() }),
  );
  const location = computed(
    () => {
      const { lineStart, lineEnd } = props().location;
      return { path: path(), lineStart, lineEnd };
    },
    {
      equals: (a, b) => a.path === b.path && a.lineStart === b.lineStart && a.lineEnd === b.lineEnd,
    },
  );
  const handle = hostFileHandle({
    model,
    target,
    absolutePath,
    observing: () => active() && appActivelyVisible(),
  });
  const findListening = computed(() => active() && props().interactive);

  const stat = computed(() => {
    const state = handle()?.state();
    return state?.status === "ready" ? state : null;
  });
  const shown = computed(
    (): Shown => {
      const current = handle();
      if (!model.client() && target()) return { kind: "offline" };
      const state = current?.state();
      if (!current || !state || state.status === "loading") return { kind: "loading" };
      if (state.status !== "ready") return { kind: "failed" };
      const panel = panelFor(state.kind, current.file.extension);
      return panel ? { kind: "panel", handle: current, panel } : { kind: "other", handle: current };
    },
    { equals: sameShown },
  );

  const download = () => {
    const file = untrack(target);
    if (file)
      downloadHostFile(
        {
          serverId: untrack(props).serverId,
          workspaceRoot: file.cwd ?? untrack(root),
          path: file.path,
        },
        toast,
      );
  };
  const preview = computed(() => props().renderUnsupportedFile);
  const request = (): FilePreviewRequest => {
    const { size, mimeType, modifiedAt, revision } = stat() ?? {
      size: 0,
      mimeType: "",
      modifiedAt: "",
    };
    return { path: absolutePath(), size, mimeType, modifiedAt, revision };
  };

  function OpenFile(own: { file: PaneFile; panel: Panel }): Child {
    if (own.panel === "image") return untrack(preview)?.(request) ?? <ImageFile file={own.file} />;
    const filePath = untrack(location).path;
    const markdown = ({ content }: TextPreviewContext) => (
      <div class="relative flex min-h-0 flex-1 flex-col">
        <div class="min-h-0 flex-1 overflow-y-auto">
          <FileMarkdownPreview
            source={content}
            filePath={filePath}
            workspaceRoot={untrack(root)}
            serverId={untrack(props).serverId}
            model={model}
            toast={toast}
            openFile={(location) => untrack(props).openFile(location)}
          />
        </div>
      </div>
    );
    const delimiter = delimiterForExtension(own.file.extension);
    const table = delimiter
      ? (context: TextPreviewContext) => (
          <DelimitedTableView
            source={context.content}
            delimiter={delimiter}
            onEdit={context.onEdit}
            onRegisterFlush={context.onRegisterFlush}
            openSource={context.openSource}
          />
        )
      : undefined;
    return (
      <TextFilePanel
        file={own.file}
        location={location}
        trackEdits={(editor) => {
          const { serverId, workspaceId, tabId } = untrack(props);
          return markUnsavedFileWrites(
            { serverId, workspaceId, tabId },
            { ...editor, path: untrack(absolutePath) },
          );
        }}
        closePane={(options) => untrack(props).closePane?.(options)}
        findListening={findListening}
        preview={own.panel === "markdown" ? markdown : own.panel === "table" ? table : undefined}
        previewLabel={own.panel === "table" ? text("panels.file.table.tab") : undefined}
      />
    );
  }

  return (
    <div data-testid="workspace-file-pane" class="relative flex min-h-0 flex-1 flex-col bg-surface">
      {() => {
        const now = shown();
        return untrack(() => {
          switch (now.kind) {
            case "offline":
              return <Unavailable message={text("panels.file.hostDisconnected")} />;
            case "loading":
              return <FilePanelLoading />;
            case "failed":
              return (
                <Unavailable
                  message={() => {
                    const state = handle()?.state();
                    return state?.status === "failed"
                      ? state.message
                      : text("panels.file.notFound");
                  }}
                  retry={() => untrack(handle)?.retry()}
                />
              );
            case "panel":
              return <OpenFile file={now.handle.file} panel={now.panel} />;
            case "other":
              return () => {
                const draw = preview();
                return untrack(
                  () =>
                    draw?.(request) ?? (
                      <DownloadInstead size={() => stat()?.size ?? 0} download={download} />
                    ),
                );
              };
          }
        });
      }}
    </div>
  );
}
