import type { Child } from "@stoa/view";

/**
 * A word or two set after a line, like where a command comes from. It is a pill: the pressed fill
 * clipped inside a hairline border, in 12px muted type, never shrinking.
 */
export function StatusBadge(props: { label: string }): Child {
  return (
    <span class="inline-flex shrink-0 items-center rounded-full border border-border bg-interactive-pressed bg-clip-padding px-2 text-caption text-muted-foreground">
      {props.label}
    </span>
  );
}
