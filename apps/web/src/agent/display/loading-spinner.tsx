import type { Child } from "@stoa/view";
import { LoaderCircle } from "@/ui/icons";

/** Named sizes in px: the boxes React Native's activity indicator took. */
const NAMED = { small: 20, large: 36 } as const;

export type SpinnerSize = keyof typeof NAMED | number;

/**
 * Something in the Pane is busy: Stoa's turning loader at the size asked (20px small, 36px large,
 * or any px), in `color` or the text color around it. Assistive technology meets an unnamed
 * progress bar, and the loader holds still for readers who asked for less motion.
 */
export function LoadingSpinner(props: { color?: string; size?: SpinnerSize }): Child {
  const size = props.size ?? "small";
  return (
    <span
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={1}
      class="relative z-0 flex min-h-0 min-w-0 shrink-0 flex-col items-center justify-center"
    >
      <LoaderCircle
        size={typeof size === "number" ? size : NAMED[size]}
        color={props.color}
        class="animate-spin motion-reduce:animate-none"
      />
    </span>
  );
}
