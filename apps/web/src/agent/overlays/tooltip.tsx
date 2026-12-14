/**
 * The Agent Pane's tooltip: Stoa's tooltip, opened when the Pane's controls open theirs. A pointer
 * resting on the trigger opens it after the trigger's delay (at once without one), keyboard focus
 * opens it at once, and leaving, losing focus or pressing the trigger closes it. Tooltips are for
 * the desktop layout unless a trigger asks for them on phone-sized screens too, where pressing the
 * trigger opens its tooltip. A hidden Pane shows none. Escape is the Pane's: it neither closes the
 * tooltip nor stops there.
 */
import { isNarrowWindow } from "@stoa/agent-core/constants/layout";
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
import { lastInputMethod } from "@/ui/layer";
import { type Align, position, type Side } from "@/ui/position";
import { presence } from "@/ui/presence";
import { surfaceActive } from "@/ui/surface";
import { TOOLTIP_CLASS, TOOLTIP_POSITIONER_CLASS } from "@/ui/tooltip";

export interface TooltipProps {
  /** What the tooltip says; nothing shows while it is empty. */
  content: MaybeAccessor<Child>;
  side?: MaybeAccessor<Side>;
  align?: MaybeAccessor<Align>;
  /** The gap to the trigger in px, 6 unless given. */
  offset?: MaybeAccessor<number>;
  /** The widest the tooltip grows in px, 320 unless given. */
  maxWidth?: MaybeAccessor<number | undefined>;
  /** How long a pointer rests on the trigger before the tooltip opens, in ms. */
  delay?: number;
  enabledOnDesktop?: MaybeAccessor<boolean>;
  enabledOnMobile?: MaybeAccessor<boolean>;
  /** A disabled trigger opens no tooltip. */
  disabled?: MaybeAccessor<boolean>;
  /** Called as a pointer comes over the trigger. */
  onHoverIn?: () => void;
  /** The tooltip's element, as it is drawn. */
  contentRef?: (element: HTMLElement) => void;
  children: (trigger: { ref: (element: HTMLElement) => void }) => Child;
}

export function Tooltip(props: TooltipProps): Child {
  const active = surfaceActive();
  const trigger = signal<HTMLElement | null>(null);
  const wanted = signal(false);
  const enabled = () =>
    active() &&
    (isNarrowWindow()
      ? read(props.enabledOnMobile ?? false)
      : read(props.enabledOnDesktop ?? true));
  const blocked = () => read(props.disabled ?? false);
  const said = () => {
    const content = read(props.content);
    return content != null && content !== false && content !== "";
  };
  const open = () => enabled() && wanted() && said() && trigger() !== null;
  const shown = presence(open);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  onCleanup(wait);
  effect(() => {
    if (!enabled() || blocked()) wait();
  });
  effect(() => {
    if (!active()) untrack(() => wanted.set(false));
  });
  const set = (next: boolean) => {
    wait();
    wanted.set(next);
  };

  const bind = (element: HTMLElement) => {
    trigger.set(element);
    // A finger has no hover: its tap reaches the trigger as a press.
    const enter = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      props.onHoverIn?.();
      if (!untrack(enabled) || untrack(blocked)) return;
      const delay = props.delay ?? 0;
      if (delay <= 0) return set(true);
      timer ??= setTimeout(() => {
        timer = undefined;
        wanted.set(true);
      }, delay);
    };
    const leave = () => set(false);
    const focus = () => {
      if (lastInputMethod() === "keyboard" && untrack(enabled) && !untrack(blocked)) set(true);
    };
    const press = () => {
      if (untrack(blocked)) return wait();
      set(isNarrowWindow() && untrack(enabled));
    };
    element.addEventListener("pointerenter", enter);
    element.addEventListener("pointerleave", leave);
    element.addEventListener("focus", focus);
    element.addEventListener("blur", leave);
    element.addEventListener("click", press);
    onCleanup(() => {
      element.removeEventListener("pointerenter", enter);
      element.removeEventListener("pointerleave", leave);
      element.removeEventListener("focus", focus);
      element.removeEventListener("blur", leave);
      element.removeEventListener("click", press);
      if (trigger.peek() === element) trigger.set(null);
    });
  };

  return [
    props.children({ ref: bind }),
    <Show when={() => shown.mounted() && trigger() !== null}>
      <Portal>
        <div
          class={TOOLTIP_POSITIONER_CLASS}
          ref={(positioner) => {
            const anchor = trigger.peek();
            const tip = positioner.firstElementChild as HTMLElement | null;
            if (!anchor || !tip) return;
            onCleanup(
              position(positioner, tip, anchor, {
                side: read(props.side ?? "top"),
                align: read(props.align ?? "center"),
                sideOffset: read(props.offset ?? 6),
              }),
            );
          }}
        >
          <div
            role="tooltip"
            data-slot="tooltip-content"
            class={TOOLTIP_CLASS}
            style={() => {
              const width = read(props.maxWidth);
              return width === undefined ? undefined : { "max-width": `${width}px` };
            }}
            ref={(element) => {
              shown.attach(element);
              props.contentRef?.(element);
            }}
          >
            {() => read(props.content)}
          </div>
        </div>
      </Portal>
    </Show>,
  ];
}
