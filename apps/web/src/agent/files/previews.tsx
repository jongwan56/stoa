import { isNarrowWindow } from "@stoa/agent-core/constants/layout";
import type { LinkScope, PaneLinks } from "@stoa/agent-core/document-links";
import type { FileLocation } from "@stoa/agent-core/host-file-location";
import { resolveMarkdownFileDirectory } from "@stoa/agent-core/markdown-paths";
import { openPaneDirectory } from "@stoa/agent-core/navigation";
import { inlinePathOpener } from "@stoa/agent-core/open-inline-path";
import type { PaneModel } from "@stoa/agent-core/pane-model";
import { splitFrontMatter } from "@stoa/agent-core/preview-content";
import type { Toaster } from "@stoa/agent-core/toast";
import {
  type Accessor,
  type Child,
  computed,
  effect,
  For,
  onCleanup,
  signal,
  untrack,
} from "@stoa/view";
import { cn } from "@/lib/utils";
import { surfaceActive } from "@/ui/surface";
import { ImageViewer, type ImageViewerSource } from "../attachments/image-viewer";
import { Markdown } from "../markdown/renderer";

/** The Agent Pane's reading column, as wide as the notices over the conversation. */
const READING_WIDTH = "var(--container-composer)";

export interface MarkdownPreviewProps {
  source: Accessor<string>;
  /** The Markdown file's path, which relative links and images are read against. */
  filePath: string;
  workspaceRoot: string;
  serverId: string;
  model: PaneModel;
  toast: Toaster;
  /** Opens a workspace file in a file Pane. */
  openFile(location: FileLocation): void;
}

/**
 * Where a Markdown preview's links lead, as a path in an answer does: a file opens in a file Pane
 * and a folder in the explorer. Relative paths are read from the file's folder. Links do nothing
 * while the Pane is off screen, and a link still being resolved is dropped when it goes off screen.
 */
function previewLinks(props: MarkdownPreviewProps): PaneLinks {
  const { model, serverId, workspaceRoot, toast } = props;
  const active = surfaceActive();
  const documentFolder =
    resolveMarkdownFileDirectory({ markdownPath: props.filePath, workspaceRoot }) ?? undefined;
  const opener = computed(() =>
    inlinePathOpener({
      workspaceRoot,
      searchNested: true,
      client: model.client(),
      openFile: (location) => props.openFile(location),
      openDirectory: (path) => openPaneDirectory(serverId, path),
    }),
  );
  effect(() => {
    const current = opener();
    if (!active()) current.cancel();
    onCleanup(() => current.cancel());
  });
  const config = () => ({
    client: model.client(),
    serverId,
    workspaceRoot,
    documentFolder,
    toast,
    openFile: ((target, exact) => {
      if (untrack(active))
        void untrack(opener)
          .open(target, exact)
          .catch((error: unknown) => toast.error(error));
    }) satisfies LinkScope["openFile"],
  });
  return { scope: config };
}

/**
 * A Markdown file's preview in the Pane's reading column: its front matter as a table of keys and
 * values, then its body as the Pane draws Markdown, with links that open what they name and
 * images that open larger.
 */
export function FileMarkdownPreview(props: MarkdownPreviewProps): Child {
  const document = computed(() => splitFrontMatter(props.source()));
  const frontMatter = computed(() => document().frontMatter);
  const opened = signal<ImageViewerSource | null>(null);
  const links = previewLinks(props);
  const body = Markdown(
    computed(() => ({
      text: document().body,
      filePath: props.filePath,
      workspaceRoot: props.workspaceRoot,
      serverId: props.serverId,
      client: props.model.client(),
      links,
      commands: null,
      openImage: (uri, fileName) => opened.set({ type: "uri", uri, fileName }),
    })),
  );
  return (
    <div class={() => cn("w-full py-4", isNarrowWindow() ? "px-3" : "px-4")}>
      <div
        class="w-full self-center px-2"
        style={{ "max-width": READING_WIDTH, "margin-inline": "auto" }}
        data-testid="markdown-preview-frame"
      >
        {() =>
          frontMatter().length > 0
            ? untrack(() => (
                <div
                  class="mb-6 overflow-hidden rounded-md border border-border"
                  data-testid="markdown-front-matter"
                >
                  <For each={frontMatter} keyBy={(row) => row.key}>
                    {(row, index) => (
                      <div
                        class={() =>
                          cn("flex flex-row items-stretch", index() > 0 && "border-t border-border")
                        }
                      >
                        <div
                          class="bg-interactive-selected px-3 py-2"
                          style={{ "flex-basis": "30%", "max-width": "180px" }}
                        >
                          <span class="font-mono text-ui text-muted-foreground select-text">
                            {() => row().key}
                          </span>
                        </div>
                        <div class="min-w-0 flex-1 px-3 py-2">
                          <span class="text-ui text-foreground select-text">
                            {() => row().value}
                          </span>
                        </div>
                      </div>
                    )}
                  </For>
                </div>
              ))
            : null
        }
        {body}
      </div>
      <ImageViewer source={opened} onClose={() => opened.set(null)} />
    </div>
  );
}
