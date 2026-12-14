/**
 * A short label for a control. It opens after the pointer rests on its trigger for the delay or at
 * once on keyboard focus, and closes when the pointer leaves, focus moves, the trigger is pressed
 * or Escape is pressed. It never takes focus and stays away while its surface is hidden.
 */
import {
  type Child,
  effect,
  type MaybeAccessor,
  onCleanup,
  Portal,
  read,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import { cn } from "@/lib/utils";
import { Layer } from "./layer";
import { uniqueId } from "./popup";
import { type Align, position, type Side } from "./position";
import { presence } from "./presence";
import { surfaceActive } from "./surface";

/** Where a tooltip is placed: above the page, never taking the pointer. */
export const TOOLTIP_POSITIONER_CLASS = "pointer-events-none isolate z-50";

/** A tooltip's look: a small dark label, with room for a shortcut's keys after its text. */
export const TOOLTIP_CLASS =
  "pointer-events-none z-50 inline-flex w-fit max-w-xs origin-(--transform-origin) items-center gap-2 rounded-md bg-tooltip px-2 py-1 text-caption text-tooltip-foreground shadow-layer-tooltip duration-instant ease-standard has-data-[slot=kbd]:pr-1 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0";

/** The delay before a pointer opens a tooltip, unless the tooltip sets its own. */
export const TOOLTIP_DELAY = 500;

export interface TooltipTrigger {
  ref: (element: HTMLElement) => void;
}

export interface TooltipProps {
  /** The tooltip's text or content; nothing shows while it is empty. */
  content: MaybeAccessor<Child>;
  side?: Side;
  align?: Align;
  sideOffset?: number;
  alignOffset?: number;
  delay?: number;
  closeDelay?: number;
  /** Keeps the tooltip closed, for example on touch screens. */
  disabled?: MaybeAccessor<boolean>;
  /** Controls the open state. */
  open?: MaybeAccessor<boolean>;
  onOpenChange?: (open: boolean) => void;
  class?: string;
  children: (trigger: TooltipTrigger) => Child;
}

export function Tooltip(props: TooltipProps): Child {
  const active = surfaceActive();
  const local = signal(false);
  const trigger = signal<HTMLElement | null>(null);
  const id = uniqueId("tooltip");
  const hasContent = () => {
    const content = read(props.content);
    return content != null && content !== false && content !== "";
  };
  const open = () =>
    active() &&
    hasContent() &&
    !read(props.disabled ?? false) &&
    (props.open === undefined ? local() : read(props.open)) &&
    trigger() !== null;
  const setOpen = (next: boolean) => {
    if (untrack(open) === next && next === untrack(local)) return;
    props.onOpenChange?.(next);
    local.set(next);
  };
  const shown = presence(open);
  const layer = new Layer({
    elements: () => [],
    back: false,
    outsidePress: false,
    dismiss: () => setOpen(false),
  });
  effect(() => {
    if (open()) layer.open();
    else layer.close();
  });
  onCleanup(() => layer.close());

  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => clearTimeout(timer);
  onCleanup(clear);
  const later = (next: boolean, delay: number) => {
    clear();
    if (delay <= 0) setOpen(next);
    else timer = setTimeout(() => setOpen(next), delay);
  };

  const bind = (element: HTMLElement) => {
    trigger.set(element);
    // The delay runs from the pointer's last move over the trigger, so a trigger that appears
    // under a pointer at rest stays quiet until the pointer moves.
    const enter = (event: PointerEvent) => {
      if (event.pointerType === "touch" || untrack(open)) return;
      later(true, props.delay ?? TOOLTIP_DELAY);
    };
    const leave = () => later(false, props.closeDelay ?? 0);
    const press = () => {
      clear();
      setOpen(false);
    };
    // Leaving by focus keeps a tooltip the pointer still rests on, as hover opened it too.
    const blur = () => {
      if (!element.matches(":hover")) press();
    };
    const focus = () => {
      if (element.matches(":focus-visible")) later(true, 0);
    };
    element.addEventListener("pointermove", enter);
    element.addEventListener("pointerleave", leave);
    element.addEventListener("pointerdown", press);
    element.addEventListener("focus", focus);
    element.addEventListener("blur", blur);
    onCleanup(() => {
      element.removeEventListener("pointermove", enter);
      element.removeEventListener("pointerleave", leave);
      element.removeEventListener("pointerdown", press);
      element.removeEventListener("focus", focus);
      element.removeEventListener("blur", blur);
      if (trigger.peek() === element) trigger.set(null);
    });
    effect(() => {
      if (open()) element.setAttribute("aria-describedby", id);
      else element.removeAttribute("aria-describedby");
    });
  };

  return [
    props.children({ ref: bind }),
    <Show when={() => shown.mounted() && trigger() !== null}>
      <Portal>
        <div
          class={TOOLTIP_POSITIONER_CLASS}
          ref={(positioner) => {
            // Children exist before the ref runs, and the Portal attaches the positioner right after.
            const popup = positioner.firstElementChild as HTMLElement;
            const anchor = trigger.peek();
            if (!anchor) return;
            onCleanup(
              position(positioner, popup, anchor, {
                side: props.side ?? "top",
                align: props.align ?? "center",
                sideOffset: props.sideOffset ?? 4,
                alignOffset: props.alignOffset ?? 0,
              }),
            );
          }}
        >
          <div
            id={id}
            role="tooltip"
            data-slot="tooltip-content"
            ref={(element) => shown.attach(element)}
            class={cn(TOOLTIP_CLASS, props.class)}
          >
            {() => read(props.content)}
          </div>
        </div>
      </Portal>
    </Show>,
  ];
}
