/**
 * The address a view shows a kept attachment at. The device's store leases it while the view
 * shows it and takes it back once the view lets the attachment go.
 */
import type { KeptAttachment } from "@stoa/agent-core/attachments/types";
import { lendPreviewUrl, returnPreviewUrl } from "@stoa/agent-core/pane-attachments";
import { type Accessor, computed, effect, onCleanup, signal } from "@stoa/view/reactive";

export type AttachmentPreview =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "ready"; url: string };

const LOADING: AttachmentPreview = { status: "loading" };
const FAILED: AttachmentPreview = { status: "failed" };

/** The fields that find an attachment's bytes; another record with the same ones shows the same. */
const bytesOf = (file: KeptAttachment) =>
  `${file.id}\n${file.storageType}\n${file.storageKey}\n${file.mimeType}`;

function giveBack(file: KeptAttachment, url: string) {
  returnPreviewUrl({ attachment: file, url }).catch((error: unknown) =>
    console.error("[attachments] A preview address was not released", { id: file.id, error }),
  );
}

/**
 * The preview of `attachment` for as long as the current scope lasts: loading until the store
 * answers, then its address or a failure. A different attachment starts over; the address shown
 * before is released then, as it is when the scope ends or an answer comes too late to show.
 */
export function attachmentPreview(
  attachment: Accessor<KeptAttachment | null | undefined>,
): Accessor<AttachmentPreview> {
  const preview = signal<AttachmentPreview>(LOADING);
  const file = computed(() => attachment() ?? null, {
    equals: (a, b) => a === b || (a !== null && b !== null && bytesOf(a) === bytesOf(b)),
  });
  effect(() => {
    const current = file();
    preview.set(LOADING);
    if (!current) return;
    let shown: string | undefined;
    let gone = false;
    onCleanup(() => {
      gone = true;
      if (shown !== undefined) giveBack(current, shown);
    });
    lendPreviewUrl(current).then(
      (url) => {
        if (gone) return giveBack(current, url);
        shown = url;
        preview.set({ status: "ready", url });
      },
      (error: unknown) => {
        if (gone) return;
        console.error("[attachments] No preview address", { id: current.id, error });
        preview.set(FAILED);
      },
    );
  });
  return preview;
}
