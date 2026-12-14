import type { Child } from "@stoa/view";

/** One step of a shortcut: a field-filled key, translucent inside a tooltip. */
export function Kbd(props: { children: Child }): Child {
  return (
    <kbd
      data-slot="kbd"
      class="rounded-sm bg-field px-1 text-foreground in-data-[slot=tooltip-content]:bg-white/20 in-data-[slot=tooltip-content]:text-tooltip-foreground"
    >
      {props.children}
    </kbd>
  );
}
