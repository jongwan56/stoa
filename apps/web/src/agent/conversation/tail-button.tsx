import { text } from "@stoa/agent-core/i18n/text";
import { type Accessor, type Child, effect, onCleanup, Show, signal } from "@stoa/view";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";
import { ChevronDown } from "@/ui/icons";
import { pressHandlers } from "../controls/button";

/** The fast motion step the button fades over. */
const FADE_MS = 150;

/**
 * Scroll to bottom: a 48px round outline button floating at the bottom middle of the conversation,
 * while the reader is away from the end or the conversation shows
 * history older than its newest. It fades in and out over the fast step, and while fading out it
 * takes no press and is out of the tab order.
 */
export function TailButton(props: {
  /** Whether the reader is away from the end, or the newest rows are not loaded. */
  offered: Accessor<boolean>;
  /** Whether the Composer track is visible below the button. */
  aboveTrack?: Accessor<boolean>;
  jump(): void;
}): Child {
  // Stays drawn while fading out.
  const drawn = signal(props.offered());
  effect(() => {
    if (props.offered()) {
      drawn.set(true);
      return;
    }
    const fade = setTimeout(() => drawn.set(false), FADE_MS);
    onCleanup(() => clearTimeout(fade));
  });
  const offered = props.offered;
  return (
    <Show when={() => offered() || drawn()}>
      <div
        class={() =>
          cn("pointer-events-none flex justify-center", props.aboveTrack?.() ? "mb-3" : "mb-4")
        }
      >
        <Button
          type="button"
          variant="outline"
          size="icon"
          aria-label={text("agentStream.scrollToBottom")}
          data-testid="scroll-to-bottom-button"
          {...pressHandlers({ onPress: () => props.jump() })}
          tabIndex={() => (offered() ? undefined : -1)}
          aria-hidden={() => (offered() ? undefined : "true")}
          class={() =>
            cn(
              "size-12 rounded-full duration-fast motion-reduce:animate-none",
              offered()
                ? "pointer-events-auto animate-in fade-in-0"
                : "pointer-events-none animate-out fade-out-0 fill-mode-forwards motion-reduce:hidden",
            )
          }
        >
          <ChevronDown class="size-6" />
        </Button>
      </div>
    </Show>
  );
}
