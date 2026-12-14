import type { PaneLinks } from "@stoa/agent-core/document-links";
import { type Accessor, type Child, signal } from "@stoa/view";
import { ImageViewer, type ImageViewerSource } from "../attachments/image-viewer";
import { Markdown, type MarkdownProps } from "../markdown/renderer";

/** Where links in a prompt lead: the Pane's link context where the prompt is shown. */
export type PromptLinks = PaneLinks;

export type PromptMarkdownProps = Pick<
  MarkdownProps,
  "text" | "compact" | "muted" | "selectable"
> & {
  links: PromptLinks;
};

/**
 * Markdown on a prompt's card: a question, a choice, a plan. Its links go where the Pane's links
 * go, and an image in it opens larger in the image viewer, which is made the first time one does.
 */
export function PromptMarkdown(props: Accessor<PromptMarkdownProps>): Child {
  const viewing = signal<ImageViewerSource | null>(null);
  const used = signal(false);
  const openImage = (uri: string, fileName?: string | null) => {
    used.set(true);
    viewing.set({ type: "uri", uri, fileName });
  };
  return [
    Markdown(() => ({ ...props(), openImage })),
    () => (used() ? <ImageViewer source={viewing} onClose={() => viewing.set(null)} /> : null),
  ];
}
