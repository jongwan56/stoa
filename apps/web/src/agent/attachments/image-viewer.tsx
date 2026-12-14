import { attachmentPreview } from "@stoa/agent-core/attachments/attachment-preview";
import type { KeptAttachment } from "@stoa/agent-core/attachments/types";
import { text } from "@stoa/agent-core/i18n/text";
import type { Size } from "@stoa/agent-core/media-transform";
import { SPACING } from "@stoa/agent-core/ui-tokens";
import {
  type Accessor,
  type Child,
  computed,
  effect,
  onCleanup,
  signal,
  untrack,
} from "@stoa/view";
import { holdImageViewerBars } from "@/native-bridge";
import { Copy, Crop, Download, SquarePen, X } from "@/ui/icons";
import { ZoomableImage } from "../display/zoomable-viewport";
import { ViewerDialog } from "../overlays/viewer-dialog";
import { createToasts, ToastViewport } from "../shell/toast";
import { copyImage, downloadImage } from "./image-actions";
import { type ImageEdits, ImageMarkup, type ImageMode } from "./image-markup";

/** An image to see larger: one kept on this device (attached or sent), or one at an address. */
export type ImageViewerSource =
  | { type: "attachment"; metadata: KeptAttachment; edits?: ImageEdits }
  | { type: "uri"; uri: string; contentSize?: Size; fileName?: string | null };

type Markup = (blob: Blob, edits: ImageEdits) => Promise<void>;

/** How large the image is fitted at first, inside the screen's padding. */
const FIRST_FIT = { padding: SPACING[4], maxWidth: 960, maxHeight: 640 };

/**
 * Shows an image larger over the whole screen while `source` names one: on a 90% black backdrop,
 * fitted at most 960×640 inside the safe area, with zoom, copy, download and close. A press on
 * the backdrop or beside the image closes it, as do Escape and Back. An image that cannot be read
 * leaves a line saying so in its place. The image stays while the viewer fades out.
 */
export function ImageViewer(props: {
  onMarkup?: Markup;
  source: Accessor<ImageViewerSource | null>;
  onClose: () => void;
}): Child {
  const open = computed(() => props.source() !== null);
  effect(() => {
    if (open()) onCleanup(holdImageViewerBars());
  });
  let last: ImageViewerSource | null = null;
  const shown = computed(() => {
    const source = props.source();
    if (source) last = source;
    else if (last?.type === "attachment" && last.edits)
      last = { type: "attachment", metadata: last.metadata };
    return last;
  });
  const close = () => props.onClose();
  return (
    <ViewerDialog open={open} onClose={close} class="bg-transparent">
      {/* biome-ignore lint/a11y/noStaticElementInteractions: Escape and the close button close it too. */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: the dialog takes Escape. */}
      <div
        class="absolute inset-0 bg-black/90"
        data-testid="attachment-lightbox-backdrop"
        onClick={close}
      />
      <Picture onMarkup={props.onMarkup} source={shown} close={close} />
    </ViewerDialog>
  );
}

function Unreadable(): Child {
  return <p class="text-ui text-muted-foreground">{text("message.attachments.imageLoadFailed")}</p>;
}

/** The image of `source`, once its address is known, or the line saying it cannot be read. */
function Picture(props: {
  onMarkup?: Markup;
  source: Accessor<ImageViewerSource | null>;
  close: () => void;
}): Child {
  const kept = attachmentPreview(() => {
    const source = props.source();
    return source?.type === "attachment" ? source.metadata : null;
  });
  const url = computed(() => {
    const source = props.source();
    if (source?.type === "uri") return source.uri;
    const preview = kept();
    return source && preview.status === "ready" ? preview.url : null;
  });
  const failed = computed(
    () => props.source()?.type === "attachment" && kept().status === "failed",
  );
  return (
    <div class="pointer-events-none relative flex min-h-0 flex-1 flex-col items-center justify-center *:pointer-events-auto">
      {() => {
        const address = url();
        if (!address) return failed() ? <Unreadable /> : null;
        const source = untrack(props.source);
        const size = source?.type === "uri" ? source.contentSize : undefined;
        const fileName =
          source?.type === "attachment" ? source.metadata.fileName : source?.fileName;
        return (
          <Zoomable
            onMarkup={props.onMarkup}
            edits={source?.type === "attachment" ? source.edits : undefined}
            address={address}
            size={size}
            fileName={fileName}
            close={props.close}
          />
        );
      }}
    </div>
  );
}

/** The zoomable image at `address`; once it fails to draw, the line saying it cannot be read. */
function Zoomable(props: {
  onMarkup?: Markup;
  edits?: ImageEdits;
  address: string;
  size?: Size;
  fileName?: string | null;
  close: () => void;
}): Child {
  const editing = signal<{ mode: ImageMode; image: HTMLImageElement } | null>(null);
  function edit(mode: ImageMode) {
    const loaded = image.peek();
    if (loaded) editing.set({ mode, image: loaded });
  }
  const broken = signal(false);
  const image = signal<HTMLImageElement | null>(null);
  const copying = signal(false);
  const downloading = signal(false);
  const toasts = createToasts();
  const copy = async () => {
    const loaded = image.peek();
    if (!loaded || copying.peek()) return;
    copying.set(true);
    try {
      await copyImage(loaded);
      toasts.api.copied();
    } catch {
      toasts.api.error(text("message.attachments.copyImageFailed"));
    } finally {
      copying.set(false);
    }
  };
  const download = async () => {
    if (!image.peek() || downloading.peek()) return;
    downloading.set(true);
    try {
      const result = await downloadImage(props.address, props.fileName);
      if (result === "saved") {
        toasts.api.show(text("message.attachments.imageSaved"), { tone: "success" });
      }
    } catch {
      toasts.api.error(text("message.attachments.downloadImageFailed"));
    } finally {
      downloading.set(false);
    }
  };
  return () => {
    const selected = editing();
    return selected && props.onMarkup ? (
      <ImageMarkup
        mode={selected.mode}
        initial={props.edits}
        image={selected.image}
        cancel={() => editing.set(null)}
        apply={props.onMarkup}
      />
    ) : broken() ? (
      <Unreadable />
    ) : (
      <>
        <ZoomableImage
          dockToolbar
          testID="attachment-lightbox"
          accessibilityLabel={text("composer.attachments.openImage")}
          uri={props.address}
          contentSize={props.size}
          fit={FIRST_FIT}
          class="w-full self-center"
          onLoad={(loaded) => image.set(loaded)}
          onError={() => broken.set(true)}
          onPressOutsideContent={props.close}
          actions={() => [
            ...(props.onMarkup
              ? [
                  {
                    icon: Crop,
                    label: text("composer.attachments.crop"),
                    disabled: !image(),
                    onPress: () => edit("crop"),
                  },
                  {
                    icon: SquarePen,
                    label: text("composer.attachments.markup"),
                    disabled: !image(),
                    onPress: () => edit("draw"),
                  },
                ]
              : []),
            {
              icon: Copy,
              label: text("message.attachments.copyImage"),
              onPress: copy,
              disabled: !image() || copying(),
            },
            {
              icon: Download,
              label: text("message.attachments.downloadImage"),
              onPress: download,
              disabled: !image() || downloading(),
            },
            {
              icon: X,
              label: text("message.attachments.closeImage"),
              onPress: props.close,
              testID: "attachment-lightbox-close",
            },
          ]}
        />
        <div class="absolute inset-x-0 top-12 z-2">
          <ToastViewport toasts={toasts} />
        </div>
      </>
    );
  };
}
