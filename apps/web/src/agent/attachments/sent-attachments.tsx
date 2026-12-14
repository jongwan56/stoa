import type { KeptAttachment } from "@stoa/agent-core/attachments/types";
import { text } from "@stoa/agent-core/i18n/text";
import type { AgentAttachment } from "@stoa/agent-protocol/pane-wire";
import { type Child, signal } from "@stoa/view";
import { ImageOff } from "@/ui/icons";
import { Tooltip } from "../overlays/tooltip";
import { ImageViewer, type ImageViewerSource } from "./image-viewer";
import { AttachmentFrame, AttachmentLabel, AttachmentThumbnail } from "./pill";
import { getAgentAttachmentPillContent } from "./pill-content";

/** An image a sent message carried: its thumbnail, which opens it larger over the screen. */
export function SentImagePill(props: { image: KeptAttachment }): Child {
  const viewing = signal<ImageViewerSource | null>(null);
  return (
    <>
      <AttachmentFrame
        onPress={() => viewing.set({ type: "attachment", metadata: props.image })}
        accessibilityLabel={text("composer.attachments.openImage")}
      >
        <AttachmentThumbnail metadata={props.image} />
      </AttachmentFrame>
      <ImageViewer source={viewing} onClose={() => viewing.set(null)} />
    </>
  );
}

/** Another attachment a sent message carried, by its name and what it is; it opens nothing. */
export function SentAttachmentPill(props: { attachment: AgentAttachment }): Child {
  const { icon: Mark, title, subtitle } = getAgentAttachmentPillContent(props.attachment);
  return (
    <AttachmentFrame>
      <AttachmentLabel icon={<Mark size={14} />} title={title} subtitle={subtitle} />
    </AttachmentFrame>
  );
}

/**
 * An image a sent message carried that its agent did not read, so the agent's record holds no
 * bytes to show: a muted mark in the thumbnail's place, named and explained by its tooltip. It
 * opens nothing (Stoa patch 0037).
 */
export function OmittedImagePill(): Child {
  const label = text("message.attachments.omittedImage");
  return (
    <Tooltip content={label} delay={250} offset={8} enabledOnDesktop enabledOnMobile={false}>
      {(tip) => (
        <div
          ref={tip.ref}
          role="img"
          aria-label={label}
          data-testid="user-message-omitted-image"
          class="flex size-12 items-center justify-center rounded-md bg-field text-muted-foreground"
        >
          <ImageOff size={16} />
        </div>
      )}
    </Tooltip>
  );
}
