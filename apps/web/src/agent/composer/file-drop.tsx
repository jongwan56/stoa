/**
 * Dropping files on the conversation. The whole conversation surface is the zone; while files it
 * can take are dragged over it, a hint covers it. A drop goes to the zone's one sink, the Composer:
 * a file from the Pane's explorer as a workspace file, files from the system to upload, and their
 * raster images as image attachments too. While its sink is busy (sending, uploading), or with no
 * sink (an archived agent), the zone takes nothing and shows no hint.
 */
import {
  readWorkspaceFileDrag,
  WORKSPACE_FILE_DRAG_TYPE,
} from "@stoa/agent-core/attachments/workspace-file-drag";
import type { DroppedItem, FileDropSink } from "@stoa/agent-core/composer/attachments/drop";
import { text } from "@stoa/agent-core/i18n/text";
import { discardAttachments } from "@stoa/agent-core/pane-attachments";
import { imagesAmong, keepImages } from "@stoa/agent-core/utils/image-attachments-from-files";
import { type Accessor, type Child, createContext, effect, onCleanup, signal } from "@stoa/view";
import { cn } from "@/lib/utils";
import { Upload } from "@/ui/icons";

export interface FileDropZone {
  /** Whether the hint shows: files it can take are over the zone, and its sink can take them. */
  hinting: Accessor<boolean>;
  /** Makes `sink` the one drops go to, until the returned function is called. */
  register(sink: () => FileDropSink): () => void;
  /** Holds drops back while the sink is busy, until the returned function is called. */
  suppress(): () => void;
  /** Listens for drags over `element` while `disabled` is not set. */
  attach(element: HTMLElement, disabled: Accessor<boolean>): () => void;
}

/** The zone the Composer's drops come from; none outside a conversation. */
export const FileDropContext = createContext<FileDropZone | null>(null, "file-drop");

function takes(types: readonly string[], sink: FileDropSink | null): boolean {
  return (
    types.includes("Files") ||
    (types.includes(WORKSPACE_FILE_DRAG_TYPE) && Boolean(sink?.onWorkspaceFile))
  );
}

export function createFileDropZone(): FileDropZone {
  const dragging = signal(false);
  const suppressions = signal(0);
  const current = signal<(() => FileDropSink) | null>(null);
  const sink = () => current.peek()?.() ?? null;
  const open = () => suppressions.peek() === 0 && current.peek() !== null;

  return {
    hinting: () => dragging() && current() !== null && suppressions() === 0,
    register(next) {
      current.set(next);
      return () => {
        if (current.peek() === next) current.set(null);
      };
    },
    suppress() {
      suppressions.update((count) => count + 1);
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        suppressions.update((count) => count - 1);
      };
    },
    attach(element, disabled) {
      // Entering a child leaves its parent: the drag is over the zone until every enter has left.
      let depth = 0;
      const stopWatching = effect(() => {
        if (!disabled()) return;
        dragging.set(false);
        depth = 0;
      });
      const types = (event: DragEvent) => [...(event.dataTransfer?.types ?? [])];
      const enter = (event: DragEvent) => {
        event.preventDefault();
        event.stopPropagation();
        if (disabled()) return;
        depth += 1;
        if (open() && takes(types(event), sink())) dragging.set(true);
      };
      const over = (event: DragEvent) => {
        event.preventDefault();
        event.stopPropagation();
        if (!event.dataTransfer) return;
        // The cursor promises a copy only where the drop will be taken.
        const accepted = !disabled() && open() && takes(types(event), sink());
        event.dataTransfer.dropEffect = accepted ? "copy" : "none";
      };
      const leave = (event: DragEvent) => {
        event.preventDefault();
        event.stopPropagation();
        if (disabled()) return;
        depth = Math.max(0, depth - 1);
        if (depth === 0) dragging.set(false);
      };
      let gone = false;
      const land = async (event: DragEvent) => {
        event.preventDefault();
        event.stopPropagation();
        dragging.set(false);
        depth = 0;
        const target = sink();
        if (disabled() || suppressions.peek() > 0 || !target) return;
        const workspaceFile = event.dataTransfer?.getData(WORKSPACE_FILE_DRAG_TYPE);
        if (workspaceFile && target.onWorkspaceFile) {
          const payload = readWorkspaceFileDrag(workspaceFile);
          if (payload) target.onWorkspaceFile(payload);
        }
        const files = [...(event.dataTransfer?.files ?? [])];
        if (files.length && target.onGenericFiles)
          target.onGenericFiles(files.map((file): DroppedItem => ({ kind: "web-file", file })));
        const receive = target.onFiles;
        const images = receive ? imagesAmong(files) : [];
        if (!receive || !images.length) return;
        const saved = await keepImages(images);
        // The upload of the same drop may have made the Composer busy; only a sink that went
        // (or a zone taken down) gives the images up.
        if (gone || sink()?.onFiles !== receive) await discardAttachments(saved);
        else if (saved.length) receive(saved);
      };
      const drop = (event: DragEvent) => {
        void land(event).catch((error) =>
          console.error("[Composer] Dropped files could not be attached", error),
        );
      };
      element.addEventListener("dragenter", enter);
      element.addEventListener("dragover", over);
      element.addEventListener("dragleave", leave);
      element.addEventListener("drop", drop);
      return () => {
        gone = true;
        stopWatching();
        element.removeEventListener("dragenter", enter);
        element.removeEventListener("dragover", over);
        element.removeEventListener("dragleave", leave);
        element.removeEventListener("drop", drop);
      };
    },
  };
}

/** The hint over the zone while it would take what is dragged over it. */
export function FileDropBackdrop(props: { zone: FileDropZone }): Child {
  return (
    <div
      class={() =>
        cn(
          "pointer-events-none absolute inset-0 flex flex-col items-center justify-center transition-opacity duration-fast",
          !props.zone.hinting() && "opacity-0",
        )
      }
      style={{ "z-index": "1000" }}
      data-testid="file-drop-backdrop"
    >
      <div class="absolute inset-0 bg-surface opacity-70" />
      <div class="relative flex flex-col items-center gap-2">
        <Upload size={32} class="text-primary" />
        <span class="text-ui font-medium text-foreground">
          {text("composer.attachments.dropFilesHere")}
        </span>
      </div>
    </div>
  );
}

/** Sends the zone's drops to `sink` while the caller's scope lives, none while `busy`. */
export function receiveDrops(
  zone: FileDropZone | null,
  sink: () => FileDropSink,
  busy: Accessor<boolean>,
): void {
  if (!zone) return;
  onCleanup(zone.register(sink));
  effect(() => {
    if (busy()) onCleanup(zone.suppress());
  });
}
