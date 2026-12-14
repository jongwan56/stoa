import { text } from "@stoa/agent-core/i18n/text";
import type { QueuedPrompt } from "@stoa/agent-core/prompt-actions";
import { type Accessor, type Child, For, Show } from "@stoa/view";
import { Button } from "@/ui/button";
import { ArrowUp, Pencil } from "@/ui/icons";
import { pressHandlers } from "../controls/button";

/**
 * The prompts waiting for the agent's running turn to end, above the Composer, oldest first: each
 * one's text on two lines at most, a button that takes it back into the field to edit and one
 * that sends it now.
 */
export function QueuedMessages(props: {
  messages: Accessor<readonly QueuedPrompt[]>;
  edit(id: string): void;
  sendNow(id: string): void;
}): Child {
  return (
    <Show when={() => props.messages().length > 0}>
      <div class="relative z-0 flex min-h-0 min-w-0 shrink-0 flex-col gap-2">
        <For each={props.messages} keyBy={(prompt) => prompt.id}>
          {(prompt) => (
            <div class="flex flex-row items-center justify-between gap-2 rounded-lg border border-border bg-field px-3 py-2">
              <span class="line-clamp-2 min-w-0 flex-1 text-ui break-words text-foreground">
                {() => prompt().text}
              </span>
              <div class="flex shrink-0 flex-row items-center gap-2">
                <Button
                  {...pressHandlers({ onPress: () => props.edit(prompt().id) })}
                  variant="secondary"
                  size="icon"
                  aria-label={text("composer.attachments.editQueuedMessage")}
                  class="rounded-full"
                >
                  <Pencil size={14} />
                </Button>
                <Button
                  {...pressHandlers({ onPress: () => props.sendNow(prompt().id) })}
                  variant="default"
                  size="icon"
                  aria-label={text("composer.attachments.sendQueuedMessageNow")}
                  class="rounded-full"
                >
                  <ArrowUp size={14} />
                </Button>
              </div>
            </div>
          )}
        </For>
      </div>
    </Show>
  );
}
