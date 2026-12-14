/** The conversation's rows for what the agent said aloud, reported, or did to its context. */

import type { PaneLinks } from "@stoa/agent-core/document-links";
import { text } from "@stoa/agent-core/i18n/text";
import { type Accessor, type Child, computed, untrack } from "@stoa/view";
import { cn } from "@/lib/utils";
import { Info, MicVocal, Scissors, TriangleAlert, XCircle } from "@/ui/icons";
import { LoadingSpinner } from "../display/loading-spinner";
import { ConversationMarkdown } from "./assistant-message";

/** What the agent said aloud, under Spoke. */
export function SpeakMessage(props: Accessor<{ message: string }>): Child {
  return (
    <div data-testid="speak-message" class="flex flex-col py-3">
      <div class="mb-2 flex flex-row items-center gap-2">
        <MicVocal size={12} class="text-muted-foreground" />
        <span class="text-ui font-normal text-muted-foreground">
          {text("message.speak.header")}
        </span>
      </div>
      <span class="text-ui text-foreground whitespace-pre-wrap">{() => props().message}</span>
    </div>
  );
}

type Level = "info" | "warning" | "error";

/** Each level's mark and its ink on a 10% tint of the same color: link blue, warning, danger. */
const LEVELS = {
  info: { Mark: Info, ink: "text-link", tint: "bg-info-surface" },
  warning: { Mark: TriangleAlert, ink: "text-warning", tint: "bg-warning-surface" },
  error: { Mark: XCircle, ink: "text-destructive", tint: "bg-danger-surface" },
} as const;

/** A notice's links lead nowhere: it belongs to no answer's workspace. */
const NO_LINKS: PaneLinks = {
  scope: () => ({}),
};

/**
 * A notice, warning or error from the agent's timeline, as a tinted card under the level's mark.
 * One written in Markdown, such as a local command's output, is drawn as the agent's terminal draws
 * it (Stoa patch 0041).
 */
export function Notification(
  props: Accessor<{ level: Level; message: string; markdown?: boolean }>,
): Child {
  const look = computed(() => LEVELS[props().level]);
  const markdown = computed(() => Boolean(props().markdown));
  return (
    <div class={() => cn("flex flex-col overflow-hidden rounded-sm", look().tint)}>
      <div class="flex flex-row items-start gap-2 p-3">
        <div class="flex h-5 shrink-0 flex-col justify-center">
          {() => {
            const { Mark, ink } = look();
            return <Mark size={16} class={ink} />;
          }}
        </div>
        {() =>
          markdown() ? (
            <div class="min-w-0 flex-1">
              {untrack(() =>
                ConversationMarkdown(() => ({
                  text: props().message,
                  compact: true,
                  links: NO_LINKS,
                  commands: null,
                })),
              )}
            </div>
          ) : (
            <span class="min-w-0 flex-1 select-text text-ui leading-5 text-foreground whitespace-pre-wrap">
              {() => props().message}
            </span>
          )
        }
      </div>
    </div>
  );
}

const COMPACTED_BY = { auto: "message.compaction.auto", manual: "message.compaction.manual" };

/** What the compaction marker says: busy, by whom it was asked, or how small the context became. */
export function compactionLabel(marker: {
  status: "loading" | "completed";
  trigger?: "auto" | "manual";
  preTokens?: number;
}): string {
  if (marker.status === "loading") return text("message.compaction.loading");
  const by = marker.trigger ? COMPACTED_BY[marker.trigger] : undefined;
  if (by) return text(by);
  if (!marker.preTokens) return text("message.compaction.completed");
  return text("message.compaction.withTokens", { tokens: Math.round(marker.preTokens / 1000) });
}

/**
 * Where the agent compacted its context: a muted label between two hairlines, with a spinner while
 * it compacts and scissors once done.
 */
export function CompactionMarker(
  props: Accessor<{
    status: "loading" | "completed";
    trigger?: "auto" | "manual";
    preTokens?: number;
  }>,
): Child {
  const busy = computed(() => props().status === "loading");
  return (
    <div class="flex flex-row items-center gap-2 px-4 py-3">
      <div class="h-px flex-1 bg-border" />
      <div class="flex flex-row items-center gap-2 text-muted-foreground">
        {() =>
          busy() ? <LoadingSpinner size="small" color="currentColor" /> : <Scissors size={12} />
        }
        <span class="text-meta">{() => compactionLabel(props())}</span>
      </div>
      <div class="h-px flex-1 bg-border" />
    </div>
  );
}
