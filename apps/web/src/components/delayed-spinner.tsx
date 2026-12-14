import { type Child, onCleanup, signal } from "@stoa/view";
import { cn } from "@/lib/utils";
import { LoaderCircle } from "@/ui/icons";

/** How long a wait stays quiet before a spinner appears; most loads finish sooner. */
export const SPINNER_DELAY_MS = 800;

/**
 * A spinner that appears only when a wait outlasts `SPINNER_DELAY_MS`, so fast loads show nothing
 * but the surface they fill. The label is always announced.
 */
export function DelayedSpinner(props: { label: string; class?: string; delayMs?: number }): Child {
  const delayMs = props.delayMs ?? SPINNER_DELAY_MS;
  const visible = signal(delayMs <= 0);
  if (delayMs > 0) {
    const timer = window.setTimeout(() => visible.set(true), delayMs);
    onCleanup(() => window.clearTimeout(timer));
  }
  return (
    <span role="status" aria-live="polite" class={cn("grid place-items-center", props.class)}>
      <LoaderCircle
        class={() =>
          cn(
            "size-5 animate-spin text-muted-foreground transition-opacity duration-fast ease-standard motion-reduce:animate-none",
            visible() ? "opacity-100" : "opacity-0",
          )
        }
      />
      <span class="sr-only">{props.label}</span>
    </span>
  );
}
