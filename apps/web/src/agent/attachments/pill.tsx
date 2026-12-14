import { attachmentPreview } from "@stoa/agent-core/attachments/attachment-preview";
import type { KeptAttachment } from "@stoa/agent-core/attachments/types";
import { isNarrowWindow } from "@stoa/agent-core/constants/layout";
import { type Child, type MaybeAccessor, read, signal } from "@stoa/view";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";
import { X } from "@/ui/icons";
import { mediaQuery } from "@/ui/media";
import { pressHandlers } from "../controls/button";

/** A pill's 48px body sits in a hairline frame with small rounded corners. */
const FRAME = "overflow-hidden rounded-sm border border-border";
/** The frame as a ghost button that opens what the body shows, without the button's own looks. */
const OPENS = cn(
  FRAME,
  "h-auto gap-0 p-0 text-left font-normal whitespace-normal hover:bg-transparent active:bg-transparent",
);
/** The remove button: a 24px disc astride the pill's top-left corner. */
const REMOVE =
  "absolute -top-2 -left-2 z-10 rounded-full after:hidden border border-border bg-interactive-selected text-muted-foreground [&_svg:not([class*='size-'])]:size-3";

const finePointer = () => mediaQuery("(hover: hover) and (pointer: fine)")();

/**
 * An attachment the Composer holds. Pressing its body opens it, and the round button on its top-left
 * corner removes it. That button is in view on the compact layout and on screens without a fine
 * pointer (nothing there hovers), and elsewhere while the pill or the button is pointed at. While
 * the Composer is locked neither takes a press.
 */
export function AttachmentPill(props: {
  onOpen: () => void;
  onRemove: () => void;
  openAccessibilityLabel: MaybeAccessor<string>;
  removeAccessibilityLabel: string;
  disabled?: MaybeAccessor<boolean>;
  testID?: string;
  children: Child;
}): Child {
  const overBody = signal(false);
  const overRemove = signal(false);
  const removable = () => isNarrowWindow() || !finePointer() || overBody() || overRemove();
  const disabled = () => Boolean(read(props.disabled));
  return (
    <div class="relative">
      <Button
        {...pressHandlers({
          onPress: () => props.onOpen(),
          onHoverIn: () => overBody.set(true),
          onHoverOut: () => overBody.set(false),
        })}
        variant="ghost"
        disabled={disabled}
        aria-label={props.openAccessibilityLabel}
        data-testid={props.testID}
        class={OPENS}
      >
        {props.children}
      </Button>
      {/* It keeps its drawn 24px on touch screens: a touch target around it would cover the middle
          of an image pill, which opens the image. */}
      <Button
        {...pressHandlers({
          onPress: () => props.onRemove(),
          onHoverIn: () => overRemove.set(true),
          onHoverOut: () => overRemove.set(false),
        })}
        variant="secondary"
        size="icon-xs"
        disabled={disabled}
        aria-label={props.removeAccessibilityLabel}
        class={() => cn(REMOVE, !removable() && "pointer-events-none opacity-0")}
      >
        <X />
      </Button>
    </div>
  );
}

/**
 * An attachment of a message already sent, in the same frame without a remove button. With
 * `onPress` the frame opens what it shows; without, it is only a picture of it.
 */
export function AttachmentFrame(props: {
  onPress?: () => void;
  accessibilityLabel?: string;
  testID?: string;
  children: Child;
}): Child {
  const open = props.onPress;
  if (!open)
    return (
      <div data-testid={props.testID} class={FRAME}>
        {props.children}
      </div>
    );
  return (
    <Button
      {...pressHandlers({ onPress: () => open() })}
      variant="ghost"
      aria-label={props.accessibilityLabel}
      data-testid={props.testID}
      class={OPENS}
    >
      {props.children}
    </Button>
  );
}

/** A body that names the attachment: its mark, then its name over what it is, one line each. */
export function AttachmentLabel(props: {
  icon?: Child;
  title: MaybeAccessor<string>;
  subtitle: MaybeAccessor<string>;
}): Child {
  return (
    <div class="flex h-12 max-w-[260px] flex-row items-center gap-2 bg-field px-3">
      {props.icon == null ? null : (
        <div class="flex w-[18px] shrink-0 items-center justify-center text-muted-foreground">
          {props.icon}
        </div>
      )}
      <div class="flex min-w-0 shrink flex-col">
        <span class="truncate text-ui text-foreground">{() => read(props.title)}</span>
        <span class="truncate text-caption text-muted-foreground">
          {() => read(props.subtitle)}
        </span>
      </div>
    </div>
  );
}

/** A square body showing a kept image, an empty field until the image can be shown. */
export function AttachmentThumbnail(props: { metadata: MaybeAccessor<KeptAttachment> }): Child {
  const preview = attachmentPreview(() => read(props.metadata));
  const url = () => {
    const current = preview();
    return current.status === "ready" ? current.url : null;
  };
  return () => {
    const src = url();
    if (!src) return <div class="size-12 bg-field" />;
    return <img src={src} alt="" draggable={false} class="size-12 object-cover" />;
  };
}
