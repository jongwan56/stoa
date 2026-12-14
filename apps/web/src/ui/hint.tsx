import type { Child, MaybeAccessor } from "@stoa/view";
import { Tooltip, type TooltipTrigger } from "./tooltip";

/**
 * Shows `text` in the app tooltip over the trigger: the full value of a truncated title, a path
 * or the meaning of a status icon. Every hint in the app uses this one tooltip, never the
 * browser's `title` bubble.
 */
export function Hint(props: {
  text: MaybeAccessor<Child>;
  children: (trigger: TooltipTrigger) => Child;
}): Child {
  return <Tooltip content={props.text}>{props.children}</Tooltip>;
}
