import type { ChosenFile } from "@stoa/agent-core/attachments/selected-file";
import type {
  ContextAttachment,
  KeptAttachment,
  TrayAttachment,
  WorkspaceFileAttachment,
} from "@stoa/agent-core/attachments/types";
import { isContextAttachment } from "@stoa/agent-core/attachments/workspace-attachment-utils";
import { contextAttachmentKey } from "@stoa/agent-core/context-capture";
import { workspaceFileDetail, workspaceFileKey } from "@stoa/agent-core/file-attachment";
import { fileTypeLabel } from "@stoa/agent-core/file-formats";
import { text } from "@stoa/agent-core/i18n/text";
import {
  type Accessor,
  type Child,
  computed,
  For,
  type MaybeAccessor,
  read,
  Show,
} from "@stoa/view";
import { FileText, ImageOff } from "@/ui/icons";
import {
  AttachmentFrame,
  AttachmentLabel,
  AttachmentPill,
  AttachmentThumbnail,
} from "../attachments/pill";
import { getWorkspaceAttachmentPillContent } from "../attachments/pill-content";
import { LoadingSpinner } from "../display/loading-spinner";
import type { ImageConversionState } from "./image-conversion";

/** A file the Composer is still uploading, shown by its name until it is attached. */
export interface PendingFileAttachment {
  id: number;
  file: ChosenFile;
}

interface TrayProps {
  attachments: Accessor<readonly TrayAttachment[]>;
  pendingFiles: Accessor<readonly PendingFileAttachment[]>;
  /** A locked Composer's pills take no presses. */
  disabled?: MaybeAccessor<boolean>;
  /** Stoa: the images being converted for the agent, or converted, by id (patch 0037). */
  imageConversions?: Accessor<ReadonlyMap<string, ImageConversionState> | undefined>;
  onOpen: (attachment: TrayAttachment) => void;
  onRemove: (index: number) => void;
}

/** The 14px mark a labelled pill leads with. */
const fileMark = () => <FileText size={14} />;

/** A pill's identity in the tray: the same attachment keeps its pill as others come and go. */
function trayKey(item: TrayAttachment, index: number): string {
  switch (item.kind) {
    case "local_file":
    case "image":
      return item.metadata.id;
    case "file":
      return item.attachment.id;
    case "workspace_file":
      return `workspace-file:${workspaceFileKey(item)}`;
  }
  return isContextAttachment(item)
    ? `workspace:${contextAttachmentKey(item)}`
    : `${item.kind}:${index}`;
}

/**
 * What the Composer holds, in its field's frame above the text: an image's thumbnail, a file's name
 * and type, a workspace file or context attachment by its label, each opening what it shows and
 * removed by its corner button, then the files still uploading, each by its name beside a spinner.
 * With nothing to show, the tray is not there.
 */
export function ComposerAttachmentTray(props: TrayProps): Child {
  const shown = computed(() => props.attachments().length + props.pendingFiles().length > 0);
  return (
    <Show when={shown}>
      <div
        class="relative z-0 flex min-h-0 min-w-0 shrink-0 flex-row flex-wrap gap-2"
        data-testid="composer-attachment-tray"
      >
        <For each={props.attachments} keyBy={trayKey}>
          {(item, index) => <TrayPill tray={props} item={item} index={index} />}
        </For>
        <For each={props.pendingFiles} keyBy={(pending) => pending.id}>
          {(pending) => (
            <AttachmentFrame testID="composer-pending-file-attachment">
              <AttachmentLabel
                icon={<LoadingSpinner size={18} color="currentColor" />}
                title={() => pending().file.fileName}
                subtitle={() => fileTypeLabel(pending().file.fileName) ?? ""}
              />
            </AttachmentFrame>
          )}
        </For>
      </div>
    </Show>
  );
}

interface PillProps {
  tray: TrayProps;
  item: Accessor<TrayAttachment>;
  index: Accessor<number>;
}

/** One attachment's pill, drawn for its kind (which its key fixes). */
function TrayPill(props: PillProps): Child {
  const first = props.item();
  if (first.kind === "image") return <ImagePill {...props} />;
  if (first.kind === "local_file" || first.kind === "file" || first.kind === "workspace_file")
    return <FilePill {...props} />;
  if (isContextAttachment(first)) return <ContextPill {...props} />;
  return null;
}

/** The pill's open and remove presses, for the attachment and place it has when pressed. */
function presses({ tray, item, index }: PillProps) {
  return {
    onOpen: () => tray.onOpen(item()),
    onRemove: () => tray.onRemove(index()),
    disabled: () => Boolean(read(tray.disabled)),
  };
}

/** A format's short name: HEIC, JPEG, WebP. */
function formatName(mimeType: string): string {
  const subtype = mimeType.slice(mimeType.indexOf("/") + 1);
  return subtype === "webp" ? "WebP" : subtype.toUpperCase();
}

/** Stoa: what the Composer did to an image its agent does not take (patch 0037). */
function conversionWords(state: ImageConversionState): string {
  if (state.status === "converted")
    return text("composer.attachments.converted", {
      from: formatName(state.from),
      to: formatName(state.to),
    });
  return text(
    state.status === "converting"
      ? "composer.attachments.converting"
      : "composer.attachments.convertFailed",
  );
}

function ImagePill(props: PillProps): Child {
  const image = computed(() => (props.item() as { metadata: KeptAttachment }).metadata);
  const conversion = computed(() => props.tray.imageConversions?.()?.get(image().id));
  const opens = text("composer.attachments.openImage");
  return (
    <AttachmentPill
      {...presses(props)}
      testID="composer-image-attachment-pill"
      openAccessibilityLabel={() => {
        const state = conversion();
        return state ? `${opens}, ${conversionWords(state)}` : opens;
      }}
      removeAccessibilityLabel={text("composer.attachments.removeImage")}
    >
      <ImageBody image={image} conversion={conversion} />
    </AttachmentPill>
  );
}

/**
 * An image pill's body: a spinner while the image is converted, a broken-image mark when that
 * failed, and otherwise its thumbnail, marked with the format it was converted to.
 */
function ImageBody(props: {
  image: Accessor<KeptAttachment>;
  conversion: Accessor<ImageConversionState | undefined>;
}): Child {
  const stage = computed(() => props.conversion()?.status ?? "none");
  const convertedTo = computed(() => {
    const state = props.conversion();
    return state?.status === "converted" ? formatName(state.to) : null;
  });
  return () => {
    if (stage() === "converting")
      return (
        <div class="flex size-12 items-center justify-center bg-field text-muted-foreground">
          <LoadingSpinner size={18} color="currentColor" />
        </div>
      );
    if (stage() === "failed")
      return (
        <div class="flex size-12 items-center justify-center bg-danger-surface text-destructive">
          <ImageOff size={14} />
        </div>
      );
    return (
      <div class="relative">
        <AttachmentThumbnail metadata={props.image} />
        {() => {
          const format = convertedTo();
          return format === null ? null : (
            <span class="absolute inset-x-0 bottom-0 bg-background/80 text-center text-caption text-foreground">
              {format}
            </span>
          );
        }}
      </div>
    );
  };
}

/** An uploaded file's or a workspace file's pill: its name and its type or place. It opens nothing. */
function FilePill(props: PillProps): Child {
  const label = computed(() => {
    const item = props.item();
    if (item.kind === "file" || item.kind === "local_file") {
      const name =
        item.kind === "file"
          ? item.attachment.fileName
          : (item.metadata.fileName ?? text("message.attachments.file"));
      return { name, detail: fileTypeLabel(name) ?? text("message.attachments.file") };
    }
    const file = item as WorkspaceFileAttachment;
    return { name: file.path.split("/").pop() ?? file.path, detail: workspaceFileDetail(file) };
  });
  const uploaded = props.item().kind !== "workspace_file";
  return (
    <AttachmentPill
      {...presses(props)}
      onOpen={() => {}}
      testID={
        uploaded ? "composer-file-attachment-pill" : "composer-workspace-file-attachment-pill"
      }
      openAccessibilityLabel={() => label().name}
      removeAccessibilityLabel={text("composer.attachments.removeFile")}
    >
      <AttachmentLabel
        icon={fileMark()}
        title={() => label().name}
        subtitle={() => label().detail}
      />
    </AttachmentPill>
  );
}

/** The open and remove buttons' names for each kind of context. */
const CONTEXT_WORDS = {
  browser_element: ["openBrowserElement", "removeBrowserElement"],
  review: ["openReview", "removeReview"],
  changeRequest: ["openContext", "removeContext"],
} as const;

/** Context a scope attached: a picked element, a review, a change request's comment or check. */
function ContextPill(props: PillProps): Child {
  const context = computed(() => props.item() as ContextAttachment);
  const content = computed(() => getWorkspaceAttachmentPillContent(context()));
  const kind = context().kind;
  const [opens, removes] =
    CONTEXT_WORDS[kind === "review" || kind === "browser_element" ? kind : "changeRequest"];
  const Mark = content().icon;
  return (
    <AttachmentPill
      {...presses(props)}
      testID="composer-review-attachment-pill"
      openAccessibilityLabel={text(`composer.attachments.${opens}`)}
      removeAccessibilityLabel={text(`composer.attachments.${removes}`)}
    >
      <AttachmentLabel
        icon={<Mark size={14} />}
        title={() => content().title}
        subtitle={() => content().subtitle}
      />
    </AttachmentPill>
  );
}
