import { copyMarkdown } from "@stoa/agent-core/conversation-clipboard";
import { text } from "@stoa/agent-core/i18n/text";
import { browserClipboard } from "@stoa/agent-core/utils/rich-clipboard-default-environment";
import { type Child, onCleanup, signal } from "@stoa/view";
import { Check, Copy } from "@/ui/icons";
import { ICON_BUTTON_GLYPH_SIZE, IconButton } from "../controls/icon-button";

/** How long the button shows its check after copying. */
const CONFIRM_MS = 1500;

/**
 * Copies a turn's answer or a sent message as Markdown, with rich text where the clipboard takes
 * it, and shows a check named Copied for a moment. Nothing is copied while `read` gives nothing.
 * As a row action it keeps its drawn size on touch screens and takes presses across the touch
 * target around it.
 */
export function CopyButton(props: { read: () => string; label?: string; class?: string }): Child {
  const copied = signal(false);
  let settle: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(settle));
  const copy = async () => {
    const markdown = props.read();
    if (!markdown) return;
    await copyMarkdown(markdown, browserClipboard());
    copied.set(true);
    clearTimeout(settle);
    settle = setTimeout(() => copied.set(false), CONFIRM_MS);
  };
  return (
    <IconButton
      label={() =>
        copied()
          ? text("message.actions.copied")
          : (props.label ?? text("message.actions.copyTurn"))
      }
      class={props.class}
      keepSizeOnTouch
      onPress={() => void copy()}
    >
      {() => {
        const Glyph = copied() ? Check : Copy;
        return <Glyph size={ICON_BUTTON_GLYPH_SIZE} />;
      }}
    </IconButton>
  );
}
