/**
 * What the Composer attaches and how: the user's own images and files (from the attachment menu,
 * a paste, a drop, or the Pane's explorer), the context its scopes add, the files still uploading,
 * the images being converted for an agent that does not take their format, and the image shown
 * larger. Both images and ordinary files stay on this device until the user sends.
 */
import type { ChosenFile } from "@stoa/agent-core/attachments/selected-file";
import type {
  ContextAttachment,
  KeptAttachment,
  OwnAttachment,
  TrayAttachment,
} from "@stoa/agent-core/attachments/types";
import {
  acceptWorkspaceFileDrop,
  type WorkspaceFileDrag,
} from "@stoa/agent-core/attachments/workspace-file-drag";
import {
  type DroppedItem,
  droppedItemsToSelectedFiles,
  type FileDropSink,
} from "@stoa/agent-core/composer/attachments/drop";
import type { PaneDraft } from "@stoa/agent-core/composer-draft";
import { openExternalUrl } from "@stoa/agent-core/external-link";
import { withWorkspaceFile } from "@stoa/agent-core/file-attachment";
import { discardAttachments, keepBlob, keepBytes } from "@stoa/agent-core/pane-attachments";
import {
  keepPickedImages,
  openAttachment,
  readChosenFiles,
  withoutAttachment,
} from "@stoa/agent-core/prompt-actions";
import { type Accessor, computed, effect, signal, untrack } from "@stoa/view";
import type { ImageEdits } from "../attachments/image-markup";
import type { PendingFileAttachment } from "./attachment-tray";
import { composerContext } from "./context-attachments";
import { imageConversions, needsConversion } from "./image-conversion";
import { pickFiles, pickImages } from "./pickers";

function attachedImages(items: readonly OwnAttachment[]): KeptAttachment[] {
  return items.flatMap((item) => (item.kind === "image" ? [item.metadata] : []));
}

/** `items` with the image `from` replaced by `to`, or `items` itself when `from` is not there. */
function replacingImage(
  items: OwnAttachment[],
  from: KeptAttachment,
  to: KeptAttachment,
): OwnAttachment[] {
  let found = false;
  const next = items.map((item) => {
    if (item.kind !== "image" || item.metadata.id !== from.id) return item;
    found = true;
    return { kind: "image" as const, metadata: to };
  });
  return found ? next : items;
}

export function composerAttachments(input: {
  draft: PaneDraft;
  serverId: string;
  workspaceId?: string | null;
  /** The image formats the agent takes, once known. */
  formats: Accessor<readonly string[] | undefined>;
  scopeKeys: Accessor<readonly string[]>;
  inspect?(attachment: ContextAttachment): void;
  /** Puts the cursor back in the field. */
  focus(): void;
  report(cause: unknown): void;
}) {
  const { draft } = input;
  const own = draft.attachments;
  const context = composerContext({ own, scopeKeys: input.scopeKeys, inspect: input.inspect });
  type Preview = { metadata: KeptAttachment; edits?: ImageEdits };
  const preview = signal<Preview | null>(null);
  const pending = signal<readonly PendingFileAttachment[]>([]);
  let nextUpload = 0;

  const conversions = imageConversions({
    formats: input.formats,
    replaceImage(from, to) {
      if (replacingImage(untrack(own), from, to) === untrack(own)) return false;
      draft.setAttachments((items) => replacingImage(items, from, to));
      const current = preview.peek();
      if (current?.metadata.id === from.id) preview.set({ ...current, metadata: to });
      return true;
    },
  });
  // A removed image's conversion goes with it.
  effect(() => {
    const images = attachedImages(own());
    if (untrack(conversions.states).size) conversions.forget(images);
  });

  const addImages = (images: KeptAttachment[]) => {
    if (!images.length) return;
    const added = images.map((metadata) => ({ kind: "image" as const, metadata }));
    draft.setAttachments((items) => items.concat(added));
    conversions.start(images);
  };

  const failed = (cause: unknown) => {
    console.error("[Composer] Could not keep attachment", cause);
    input.report(cause);
  };

  /** Keeps `files`, showing each by its name until the local store has it. */
  const keepFiles = async (files: ChosenFile[]) => {
    if (!files.length) return;
    const first = nextUpload;
    nextUpload += files.length;
    const ids = new Set(files.map((_, index) => first + index));
    pending.update((list) =>
      list.concat(files.map((file, index) => ({ id: first + index, file }))),
    );
    try {
      const chosen = await readChosenFiles(files);
      const kept = await Promise.all(
        chosen.map(async (file) => ({
          kind: "local_file" as const,
          metadata: await keepBytes(file),
        })),
      );
      draft.setAttachments((items) => items.concat(kept));
    } finally {
      pending.update((list) => list.filter(({ id }) => !ids.has(id)));
    }
  };

  const chooseFiles = async () => {
    try {
      const chosen = await pickFiles();
      if (chosen) await keepFiles(chosen);
    } catch (cause) {
      failed(cause);
    }
  };
  const chooseImages = async () => {
    try {
      const kept = await keepPickedImages(pickImages, keepBlob);
      if (kept.length) addImages(kept);
    } catch (cause) {
      failed(cause);
    }
  };
  const dropFiles = async (items: DroppedItem[]) => {
    try {
      const files = droppedItemsToSelectedFiles(items);
      if (!files.length) return;

      await keepFiles(files);
    } catch (cause) {
      failed(cause);
    }
  };
  const dropWorkspaceFile = (payload: WorkspaceFileDrag) => {
    if (!input.workspaceId) return;
    const file = acceptWorkspaceFileDrop({
      payload,
      serverId: input.serverId,
      workspaceId: input.workspaceId,
    });
    if (!file) return;
    draft.setAttachments((items) => withWorkspaceFile(items, file));
    input.focus();
  };

  return {
    context,
    /** Everything the tray shows and a send takes: the user's own, then the context. */
    selected: context.selected,
    pending: pending as Accessor<readonly PendingFileAttachment[]>,
    uploading: computed(() => pending().length > 0),
    conversions: conversions.states,
    preview: preview as Accessor<Preview | null>,
    async applyMarkup(blob: Blob, edits: ImageEdits) {
      const current = preview.peek();
      if (!current) return;
      const from = current.metadata;
      const to = await keepBlob({
        blob,
        mimeType: blob.type,
        fileName: current.edits
          ? from.fileName
          : `${from.fileName?.replace(/\.[^.]+$/, "") || "image"}-marked.png`,
      });
      if (
        preview.peek() !== current ||
        !attachedImages(untrack(own)).some((image) => image.id === from.id)
      ) {
        await discardAttachments([to]);
        if (preview.peek() === current) throw new Error("Image changed during markup");
        return;
      }
      draft.setAttachments((items) => replacingImage(items, from, to));
      preview.set({ metadata: to, edits });
      conversions.start([to]);
    },
    closePreview: () => preview.set(null),
    addImages,
    chooseFiles,
    chooseImages,
    /** What files dropped on the conversation go to. */
    dropSink: (): FileDropSink => ({
      onFiles: addImages,
      onGenericFiles: dropFiles,
      onWorkspaceFile: dropWorkspaceFile,
    }),
    open(attachment: TrayAttachment) {
      openAttachment(attachment, {
        image: (metadata) => preview.set({ metadata }),
        workspace: (item) => context.open(item),
        external: (url) => void openExternalUrl(url),
      });
    },
    remove(index: number) {
      if (context.remove(untrack(context.selected)[index])) return;
      draft.setAttachments((items) => withoutAttachment(items, index, discardAttachments));
    },
    /**
     * Starts converting images not yet started; resolves whether every image can be sent once the
     * conversions end, or gives null when nothing is left to wait for.
     */
    readyToSend(): Promise<boolean> | null {
      const images = attachedImages(untrack(own));
      const formats = untrack(input.formats);
      const states = untrack(conversions.states);
      conversions.start(
        images.filter(
          ({ id, mimeType }) =>
            needsConversion(mimeType, formats) && !conversions.isConverting(id) && !states.has(id),
        ),
      );
      const waiting = images.some(
        ({ id }) =>
          conversions.isConverting(id) || untrack(conversions.states).get(id)?.status === "failed",
      );
      return waiting ? conversions.settle(images) : null;
    },
    /** The user's attachments as they stand now. */
    own: () => untrack(own),
  };
}

export type ComposerAttachments = ReturnType<typeof composerAttachments>;
