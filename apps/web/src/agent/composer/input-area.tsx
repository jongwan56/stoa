import { COMPOSER_MIN_HEIGHT } from "@stoa/agent-core/constants/layout";
import type { Accessor, Child } from "@stoa/view";
import { cn } from "@/lib/utils";

/**
 * The Composer's place under the conversation: a footer-tall band centring a column as wide as
 * the conversation's 800px reading column, in which the queued prompts, a send error and the field
 * stack. Full screen, the column fills the dock and the band drops its gutter, which the full
 * screen editor draws itself.
 */
export function ComposerInputArea(props: {
  fullscreen: Accessor<boolean>;
  /** Drawn before the band, outside its column. */
  before?: Child;
  children: Child;
}): Child {
  const { fullscreen } = props;
  return (
    <div
      class={() =>
        cn("relative z-0 flex min-h-0 min-w-0 flex-col", fullscreen() ? "flex-1 shrink" : "shrink")
      }
    >
      {props.before}
      <div
        class={() =>
          cn(
            "relative z-0 mx-auto flex w-full min-w-0 flex-col overflow-visible",
            fullscreen() ? "min-h-0 flex-1 shrink items-stretch" : "shrink items-center px-4",
          )
        }
        style={() => (fullscreen() ? undefined : { "min-height": `${COMPOSER_MIN_HEIGHT}px` })}
      >
        <div
          class={() =>
            cn(
              "relative z-0 flex min-h-0 w-full min-w-0 flex-col gap-3",
              // The conversation's 800px reading column.
              fullscreen() ? "max-w-full flex-1 shrink" : "max-w-(--container-composer) shrink",
            )
          }
        >
          {props.children}
        </div>
      </div>
    </div>
  );
}

/** The column the field and its suggestions anchor to, inside `ComposerInputArea`. */
export function inputAnchorClass(fullscreen: boolean): string {
  return cn(
    "relative z-0 flex min-h-0 w-full min-w-0 flex-col gap-3",
    fullscreen ? "max-w-full flex-1 shrink" : "shrink",
  );
}
