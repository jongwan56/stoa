import { type Child, type MaybeAccessor, read } from "@stoa/view";
import type { JSX } from "@stoa/view/jsx-runtime";
import { cn } from "@/lib/utils";
import { CircleX } from "./icons";

export type AlertProps = Omit<JSX.IntrinsicElements["div"], "class" | "role" | "children"> & {
  class?: MaybeAccessor<string | undefined>;
  /** What went wrong. */
  children: Child;
  /** What the person can do about it, such as trying again, at the end of the notice. */
  action?: Child;
};

/**
 * What went wrong, said next to what failed: Stoa's inline danger notice. A rounded 12px card tinted
 * with `danger-surface`, its words in `danger` after a circled cross, and an optional action at the
 * end. Screen readers hear the message at once, as an alert, without the action. Every inline error
 * is this card; toasts and whole-surface states have their own.
 */
export function Alert(props: AlertProps): Child {
  const { class: className, children, action, ...rest } = props;
  return (
    <div
      data-slot="alert"
      {...rest}
      class={() =>
        cn(
          "flex min-w-0 items-center gap-2 rounded-xl bg-danger-surface p-3 text-meta text-destructive",
          read(className),
        )
      }
    >
      <CircleX class="size-3.5 shrink-0" />
      <p role="alert" class="m-0 min-w-0 flex-1 [overflow-wrap:anywhere]">
        {children}
      </p>
      {action}
    </div>
  );
}
