import { createAssistantSelectionClipboardContent } from "@stoa/agent-core/copy-conversation-selection";
import type { Child } from "@stoa/view";

/** Puts what is selected in the conversation on the clipboard: answers as Markdown text and as HTML. */
function copySelection(event: ClipboardEvent) {
  const copied = createAssistantSelectionClipboardContent(window.getSelection());
  if (!copied || !event.clipboardData) return;
  event.preventDefault();
  event.clipboardData.setData("text/plain", copied.plainText);
  event.clipboardData.setData("text/html", copied.html);
}

/**
 * The conversation's surface on the Pane's surface color. Copying a selection in it gives the
 * answers' Markdown as plain text and their HTML as rich text.
 */
export function AssistantSelectionCopySurface(props: { children: Child }): Child {
  return (
    <div
      onCopy={copySelection}
      class="relative z-0 flex min-h-0 min-w-0 flex-1 flex-col bg-surface"
    >
      {props.children}
    </div>
  );
}
