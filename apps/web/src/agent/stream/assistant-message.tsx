import { answerToDraw, utf8Length } from "@stoa/agent-core/answer-budget";
import type { StoaDaemonClient } from "@stoa/agent-core/client";
import type { PaneLinks } from "@stoa/agent-core/document-links";
import { text } from "@stoa/agent-core/i18n/text";
import { rememberAnswerHeight } from "@stoa/agent-core/message-measurements";
import { revealedText } from "@stoa/agent-core/revealed-text";
import {
  type Accessor,
  type Child,
  computed,
  onCleanup,
  readContext,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import { cn } from "@/lib/utils";
import { ImageViewer, type ImageViewerSource } from "../attachments/image-viewer";
import { Markdown, type MarkdownProps } from "../markdown/renderer";
import { isRenderProfileEnabled } from "../shell/render-profile";
import { AnswerPositionContext } from "./answer-position";

/**
 * Markdown as the conversation draws it, whose images open larger over the screen when pressed.
 * The viewer is made the first time an image opens, so the many rows that never open one hold none.
 */
export function ConversationMarkdown(props: Accessor<Omit<MarkdownProps, "openImage">>): Child {
  const opened = signal<ImageViewerSource | null>(null);
  const used = signal(false);
  const open = (uri: string, fileName?: string | null) => {
    used.set(true);
    opened.set({ type: "uri", uri, fileName });
  };
  return [
    Markdown(() => ({ ...props(), openImage: open })),
    <Show when={used}>
      <ImageViewer source={opened} onClose={() => opened.set(null)} />
    </Show>,
  ];
}

/** Where the answer drops the padding above or below it, beside rows that keep their own. */
export type AnswerSpacing = "default" | "compactTop" | "compactBottom" | "compactBoth";

export interface AssistantMessageProps {
  text: string;
  /** Whether the answer is still arriving. */
  phase: "streaming" | "complete";
  /** Find shows the whole answer at once, past the length the conversation draws. */
  whole?: boolean;
  /** The answer's place for render profiles. */
  occurrenceKey: string;
  spacing?: AnswerSpacing;
  /** Where the answer's links lead. */
  links: PaneLinks;
  /** The agent's commands, which a link to one puts in the Composer. */
  commands: MarkdownProps["commands"];
  client?: StoaDaemonClient | null;
  workspaceRoot?: string;
  serverId?: string;
}

/**
 * An answer: its Markdown, revealed over the following frames while it streams, selectable, and
 * cut at the length the conversation draws, with a line giving its full size once it is complete.
 * Its drawn height is kept for the conversation's estimates of rows it has not drawn.
 */
export function AssistantMessage(props: Accessor<AssistantMessageProps>): Child {
  const full = computed(() => props().text);
  const whole = computed(() => Boolean(props().whole));
  const cut = computed(() => (whole() ? { text: full(), capped: false } : answerToDraw(full())));
  const streaming = computed(() => props().phase === "streaming");
  const position = readContext(AnswerPositionContext);
  const shown = revealedText(
    () => cut().text,
    () => streaming() && !whole(),
    position,
  );

  const fullBytes = computed(() => (cut().capped && !streaming() ? utf8Length(full()) : null));
  const profiled = isRenderProfileEnabled();
  const edges = () => props().spacing ?? "default";

  const measure = (element: HTMLElement) => {
    const observer = new ResizeObserver(() =>
      rememberAnswerHeight({
        markdown: untrack(shown),
        width: element.offsetWidth,
        height: element.offsetHeight,
      }),
    );
    observer.observe(element);
    onCleanup(() => observer.disconnect());
  };

  return (
    <article
      ref={measure}
      data-testid="assistant-message"
      data-message-text="true"
      data-reveal-key={() => (profiled ? props().occurrenceKey : undefined)}
      data-reveal-length={() => (profiled ? String(shown().length) : undefined)}
      class={() =>
        cn(
          "flex select-text flex-col py-3",
          (edges() === "compactTop" || edges() === "compactBoth") && "pt-0",
          (edges() === "compactBottom" || edges() === "compactBoth") && "pb-0",
        )
      }
    >
      {ConversationMarkdown(() => {
        const { links, commands, client, workspaceRoot, serverId } = props();
        return {
          text: shown(),
          inlineVisualizations: true,
          links,
          commands,
          client,
          workspaceRoot,
          serverId,
          streaming: streaming() || shown().length < cut().text.length,
        };
      })}
      {() => {
        const bytes = fullBytes();
        return bytes === null ? null : (
          <span
            data-testid="assistant-message-capped-notice"
            class="mt-3 text-ui italic text-muted-foreground"
          >
            {text("agentStream.messageCapped", { bytes })}
          </span>
        );
      }}
    </article>
  );
}
