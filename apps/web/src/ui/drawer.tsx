/**
 * A panel that slides in from an edge over a dimmed backdrop, as Stoa's sheets on compact
 * screens and its mobile navigation. It holds focus while open and follows a finger: dragged
 * towards its edge it closes, and with snap points it rests at the nearest of its set heights,
 * opening at the first. Content that scrolls keeps its own scrolling until it reaches its edge.
 */
import {
  type Accessor,
  type Child,
  createContext,
  effect,
  type MaybeAccessor,
  onCleanup,
  Portal,
  read,
  readContext,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import type { JSX } from "@stoa/view/jsx-runtime";
import { text } from "@/i18n/text";
import { cn } from "@/lib/utils";
import { Button, type ButtonProps } from "./button";
import { XIcon } from "./icons";
import {
  attachPart,
  attachPopup,
  createPopup,
  type FocusOptions,
  type Popup,
  PopupProvider,
  type PopupRootProps,
  type TriggerProps,
  triggerProps,
} from "./popup";

export type DrawerSide = "bottom" | "left" | "right" | "top";
export type SwipeDirection = "down" | "up" | "left" | "right";
/** A height the drawer can rest at: px as `"480px"` or a number, or a share of the screen ≤ 1. */
export type SnapPoint = string | number;

/** The share of its size a slow drag must pass to close the drawer. */
const CLOSE_SHARE = 0.5;
/** The share a slow pull crosses before the drawer settles open. */
const OPEN_SHARE = 0.35;
/** A shorter pull opens only after a deliberate flick, measured in px and px/ms. */
const OPEN_FLICK_DISTANCE = 24;
const OPEN_FLICK_VELOCITY = 0.35;
/** A release faster than this, in px/ms towards the edge, closes or moves on a detent. */
const FLICK_VELOCITY = 0.1;
/** How far a finger moves before the drawer decides whether the drag is its own. */
const DRAG_SLOP = 4;
/** Let a small amount of finger motion on the backdrop still count as a tap. */
const BACKDROP_DRAG_SLOP = 10;
/** The base duration the swipe strength scales, matching the drawer's transition. */
const SETTLE_MS = 280;

interface DrawerState {
  popup: Popup;
  direction: Accessor<SwipeDirection>;
  snapPoints: Accessor<readonly SnapPoint[] | undefined>;
  /** The snap point the drawer rests at. */
  snapIndex: ReturnType<typeof signal<number>>;
  /** Set while a page gesture pulls the drawer open: its distance from the edge, in px. */
  opening: ReturnType<typeof signal<number | null>>;
  nested: Accessor<boolean>;
  swipeBackdrop: boolean;
}

const DrawerContext = createContext<DrawerState | null>(null, "drawer");

function currentDrawer(name: string): DrawerState {
  const state = readContext(DrawerContext);
  if (!state) throw new Error(`${name} must be inside a Drawer`);
  return state;
}

export interface DrawerProps extends PopupRootProps {
  /** The direction a finger moves to close the drawer; down by default. */
  swipeDirection?: MaybeAccessor<SwipeDirection>;
  /** A touch can drag a side drawer closed from its dimmed backdrop as well as the panel. */
  swipeBackdrop?: boolean;
  snapPoints?: MaybeAccessor<readonly SnapPoint[] | undefined>;
  /** Once the drawer has finished opening or leaving. */
  onOpenChangeComplete?: (open: boolean) => void;
  /**
   * The drawer opens over another sheet or dialog, which keeps the one dimmed backdrop, as Base
   * UI's nested drawers do; its own backdrop stays clear but still takes the presses outside it.
   */
  nested?: MaybeAccessor<boolean>;
  /** Receives the handle a page gesture pulls the drawer open with. */
  pullRef?: (pull: DrawerPull) => void;
  children: Child | ((popup: Popup) => Child);
}

export function Drawer(props: DrawerProps): Child {
  const swipeBackdrop = props.swipeBackdrop ?? false;
  const popup = createPopup(props, {
    modal: true,
    // A moved touch belongs to the swipe recognizer. A backdrop tap still dismisses normally.
    outsidePress: swipeBackdrop ? (event) => event.type !== "touchmove" : true,
  });
  const state: DrawerState = {
    popup,
    direction: () => read(props.swipeDirection ?? "down"),
    snapPoints: () => read(props.snapPoints),
    snapIndex: signal(0),
    opening: signal<number | null>(null),
    nested: () => read(props.nested ?? false),
    swipeBackdrop,
  };
  props.pullRef?.(drawerPull(state));
  // A drawer that opens again starts at its first snap point.
  effect(() => {
    if (popup.open()) untrack(() => state.snapIndex.set(0));
  });
  if (props.onOpenChangeComplete) {
    // Only changes are reported, not the state the drawer starts in.
    let settled = untrack(popup.open);
    effect(() => {
      const mounted = popup.presence.mounted();
      const open = popup.open();
      const done = open ? mounted : !mounted;
      if (!done || settled === open) return;
      settled = open;
      untrack(() => props.onOpenChangeComplete?.(open));
    });
  }
  const children = props.children;
  return (
    <DrawerContext.Provider value={state}>
      <PopupProvider popup={popup}>
        {typeof children === "function" && children.length > 0
          ? (children as (popup: Popup) => Child)(popup)
          : (children as Child)}
      </PopupProvider>
    </DrawerContext.Provider>
  );
}

/** Makes its child the drawer's trigger: `{(trigger) => <Button {...trigger}>…</Button>}`. */
export function DrawerTrigger(props: { children: (trigger: TriggerProps) => Child }): Child {
  const state = currentDrawer("DrawerTrigger");
  return props.children({
    ...triggerProps(state.popup),
    "data-slot": "drawer-trigger",
  } as TriggerProps);
}

/** A button that closes the drawer it is in, then does what its `onClick` asks. */
export function DrawerClose(props: ButtonProps): Child {
  const state = currentDrawer("DrawerClose");
  const { onClick, ...rest } = props;
  return (
    <Button
      data-slot="drawer-close"
      {...rest}
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented) state.popup.setOpen(false, "trigger", event);
      }}
    />
  );
}

const overlayClass =
  "fixed inset-0 z-50 min-h-dvh bg-black/25 opacity-[calc(1-var(--drawer-swipe-progress))] transition-opacity duration-overlay ease-emphasized data-swiping:duration-0 data-ending-style:opacity-0 data-starting-style:opacity-0 data-ending-style:duration-[calc(var(--drawer-swipe-strength)*280ms)] supports-[-webkit-touch-callout:none]:absolute";

const contentClasses = [
  "pointer-events-auto relative flex touch-auto flex-col gap-4 overflow-hidden overscroll-contain bg-popover bg-clip-padding text-control text-popover-foreground shadow-layer-overlay outline-none transition-transform duration-overlay ease-emphasized will-change-transform data-swiping:select-none data-swiping:duration-0 data-ending-style:duration-[calc(var(--drawer-swipe-strength)*280ms)]",
  "data-[side=bottom]:-mb-12 data-[side=bottom]:max-h-[calc(82dvh+3rem)] data-[side=bottom]:w-full data-[side=bottom]:rounded-t-3xl data-[side=bottom]:pb-[calc(env(safe-area-inset-bottom)+3rem)] data-[side=bottom]:[transform:translateY(var(--drawer-swipe-movement-y))] data-[side=bottom]:data-ending-style:[transform:translateY(calc(100%-3rem+2px))] data-[side=bottom]:data-starting-style:[transform:translateY(calc(100%-3rem+2px))]",
  "data-[side=left]:h-full data-[side=left]:w-[min(88vw,320px)] data-[side=left]:pb-[env(safe-area-inset-bottom)] data-[side=left]:pt-[env(safe-area-inset-top)] data-[side=left]:[transform:translateX(var(--drawer-swipe-movement-x))] data-[side=left]:data-ending-style:[transform:translateX(-100%)] data-[side=left]:data-starting-style:[transform:translateX(-100%)]",
  "data-[side=right]:h-full data-[side=right]:w-[min(88vw,320px)] data-[side=right]:pb-[env(safe-area-inset-bottom)] data-[side=right]:pt-[env(safe-area-inset-top)] data-[side=right]:[transform:translateX(var(--drawer-swipe-movement-x))] data-[side=right]:data-ending-style:[transform:translateX(100%)] data-[side=right]:data-starting-style:[transform:translateX(100%)]",
  "data-[side=top]:-mt-12 data-[side=top]:max-h-[calc(82dvh+3rem)] data-[side=top]:w-full data-[side=top]:rounded-b-3xl data-[side=top]:pt-[calc(env(safe-area-inset-top)+3rem)] data-[side=top]:[transform:translateY(var(--drawer-swipe-movement-y))] data-[side=top]:data-ending-style:[transform:translateY(calc(-100%+3rem-2px))] data-[side=top]:data-starting-style:[transform:translateY(calc(-100%+3rem-2px))]",
];

export type DrawerContentProps = Omit<JSX.IntrinsicElements["div"], "class" | "children"> & {
  side?: DrawerSide;
  showCloseButton?: boolean;
  /** Overrides where focus goes as the drawer opens and closes. */
  initialFocus?: FocusOptions["initialFocus"];
  finalFocus?: FocusOptions["finalFocus"];
  class?: MaybeAccessor<string | undefined>;
  children?: Child;
};

export function DrawerContent(props: DrawerContentProps): Child {
  const state = currentDrawer("DrawerContent");
  const { popup } = state;
  const {
    side = "bottom",
    showCloseButton = true,
    class: className,
    children,
    ref,
    initialFocus,
    finalFocus,
    ...rest
  } = props;
  let backdrop: HTMLElement | undefined;
  return (
    <Show when={popup.presence.mounted}>
      <Portal>
        <div
          data-slot="drawer-overlay"
          class={() =>
            cn(
              overlayClass,
              state.swipeBackdrop && "touch-none",
              state.nested() && "bg-transparent",
            )
          }
          ref={(element) => {
            backdrop = element;
            attachPart(popup, element, { inside: false });
            // Leaving, it takes no press, as Base UI's: a press meant for what it uncovers reaches that.
            effect(() => {
              element.style.pointerEvents = popup.open() ? "" : "none";
            });
          }}
        />
        <div
          data-slot="drawer-viewport"
          data-side={side}
          class="pointer-events-none fixed inset-0 z-50 flex data-[side=bottom]:items-end data-[side=bottom]:justify-center data-[side=left]:items-stretch data-[side=left]:justify-start data-[side=right]:items-stretch data-[side=right]:justify-end data-[side=top]:items-start data-[side=top]:justify-center"
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby={() => popup.titleId()}
            aria-describedby={() => popup.descriptionId()}
            data-swipe-direction={() => state.direction()}
            data-slot="drawer-content"
            data-side={side}
            {...rest}
            class={() => cn(...contentClasses, read(className))}
            ref={(element) => {
              // Keep touch focus inside the modal without painting a container ring; keyboard
              // users start on a control and get the trigger back on dismissal.
              attachPopup(popup, element, {
                initialFocus:
                  initialFocus ?? ((method) => (method === "keyboard" ? true : element)),
                finalFocus: finalFocus ?? ((method) => method !== "touch" && method !== "pen"),
              });
              swipeable(state, element, backdrop);
              ref?.(element);
            }}
          >
            {side === "bottom" ? (
              <div
                class="mx-auto mt-2 h-1 w-9 flex-none rounded-full bg-border-strong"
                aria-hidden="true"
              />
            ) : null}
            <div data-slot="drawer-body" class="contents">
              {children}
            </div>
            {showCloseButton ? (
              <Button
                variant="ghost"
                size="icon-sm"
                class="absolute top-[max(var(--spacing-control),env(safe-area-inset-top))] right-3"
                data-slot="drawer-close"
                onClick={(event) => popup.setOpen(false, "trigger", event)}
              >
                <XIcon />
                <span class="sr-only">{text("general.action.close")}</span>
              </Button>
            ) : null}
          </div>
        </div>
      </Portal>
    </Show>
  );
}

/** How the drawer's swipe axis maps screen movement: + is towards its closing edge. */
function axisOf(direction: SwipeDirection): { axis: "x" | "y"; sign: 1 | -1 } {
  if (direction === "down") return { axis: "y", sign: 1 };
  if (direction === "up") return { axis: "y", sign: -1 };
  if (direction === "right") return { axis: "x", sign: 1 };
  return { axis: "x", sign: -1 };
}

function sizeOf(element: HTMLElement, axis: "x" | "y"): number {
  const rect = element.getBoundingClientRect();
  return axis === "y" ? rect.height : rect.width;
}

/** A snap point's visible size in px. */
function snapSize(point: SnapPoint, axis: "x" | "y"): number {
  const screen = axis === "y" ? window.innerHeight : window.innerWidth;
  if (typeof point === "number") return point <= 1 ? point * screen : point;
  const value = Number.parseFloat(point);
  if (point.endsWith("%")) return (value / 100) * screen;
  if (point.endsWith("rem"))
    return value * (Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16);
  return value;
}

/** Offsets from fully open, towards the closing edge, at which the drawer rests. */
function restingOffsets(state: DrawerState, element: HTMLElement, axis: "x" | "y"): number[] {
  const points = untrack(state.snapPoints);
  if (!points?.length) return [0];
  const size = sizeOf(element, axis);
  return points.map((point) => Math.max(0, size - snapSize(point, axis)));
}

const noSwipeSelector =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="slider"], [data-drawer-swipe="ignore"]';

/** The nearest element between `target` and the drawer that scrolls along the swipe axis. */
function scrollerOf(target: Element, boundary: HTMLElement, axis: "x" | "y"): HTMLElement | null {
  for (let node: Element | null = target; node && node !== boundary; node = node.parentElement) {
    if (!(node instanceof HTMLElement)) continue;
    const style = getComputedStyle(node);
    const overflow = axis === "y" ? style.overflowY : style.overflowX;
    const scrolls =
      axis === "y" ? node.scrollHeight > node.clientHeight : node.scrollWidth > node.clientWidth;
    if (/(auto|scroll)/.test(overflow) && scrolls) return node;
  }
  return null;
}

/** Whether `scroller` can still scroll as a finger moving `towardsEdge` would scroll it. */
function canScroll(scroller: HTMLElement, axis: "x" | "y", sign: 1 | -1, towardsEdge: boolean) {
  const position = axis === "y" ? scroller.scrollTop : scroller.scrollLeft;
  const max =
    axis === "y"
      ? scroller.scrollHeight - scroller.clientHeight
      : scroller.scrollWidth - scroller.clientWidth;
  // A finger moving towards the closing edge scrolls the content back towards its start
  // (for a bottom drawer, towards the top).
  const backwards = towardsEdge === (sign === 1);
  return backwards ? position > 0 : position < max - 1;
}

/** Tracks a release's velocity from the moves of the last 100ms. */
class VelocityTracker {
  private samples: { at: number; position: number }[] = [];
  add(position: number, at = performance.now()): void {
    this.samples.push({ at, position });
    while (this.samples.length > 2 && at - (this.samples[0] as { at: number }).at > 100)
      this.samples.shift();
  }
  /** px/ms; zero when the moves span less than a frame, as no hand moves that fast. */
  velocity(at = performance.now()): number {
    const first = this.samples[0];
    const last = this.samples.at(-1);
    if (!first || !last || at - last.at > 100) return 0;
    const elapsed = last.at - first.at;
    return elapsed < 16 ? 0 : (last.position - first.position) / elapsed;
  }
}

function setMovement(element: HTMLElement, axis: "x" | "y", value: number): void {
  const name = axis === "y" ? "--drawer-swipe-movement-y" : "--drawer-swipe-movement-x";
  element.style.setProperty(name, `${value}px`);
}

/** Rubber-bands a drag past the drawer's fully open position. */
function damp(overshoot: number): number {
  return -Math.sqrt(Math.max(0, -overshoot)) * 2;
}

/**
 * How faded the backdrop is with the drawer at `offset`. With snap points the screen behind dims
 * only as the drawer rises from the next-largest snap point to the largest, as Base UI's does;
 * without them it stays dimmed until a swipe moves the drawer.
 */
function snapFade(offsets: readonly number[], offset: number): number {
  if (offsets.length < 2) return 0;
  const [largest = 0, next = 0] = [...offsets].sort((a, b) => a - b);
  const range = next - largest;
  return range > 0 ? Math.min(1, Math.max(0, (offset - largest) / range)) : 0;
}

/** Makes the drawer follow a finger along its swipe axis. */
function swipeable(
  state: DrawerState,
  element: HTMLElement,
  backdrop: HTMLElement | undefined,
): void {
  const { popup } = state;
  const parts = backdrop ? [element, backdrop] : [element];
  const swipeSurfaces = state.swipeBackdrop ? parts : [element];
  const setProgress = (progress: number) => {
    for (const part of parts) part.style.setProperty("--drawer-swipe-progress", String(progress));
  };
  const setSwiping = (swiping: boolean) => {
    for (const part of parts) part.toggleAttribute("data-swiping", swiping);
  };
  const setStrength = (strength: number) => {
    for (const part of parts) part.style.setProperty("--drawer-swipe-strength", String(strength));
  };
  // At rest the drawer is moved by nothing, so its transform is an identity one, as Base UI's.
  setMovement(element, "x", 0);
  setMovement(element, "y", 0);
  setProgress(0);
  setStrength(1);

  let drag:
    | {
        pointerId: number;
        startX: number;
        startY: number;
        claimed: boolean;
        surface: HTMLElement;
        offset: number;
        offsets: number[];
        size: number;
        movement: number;
        tracker: VelocityTracker;
      }
    | undefined;

  // The resting snap point as the drawer's offset, which depends on its size: placed again once
  // the drawer is laid out and whenever its size changes.
  const rest = () => {
    const points = untrack(state.snapPoints);
    const { axis, sign } = axisOf(untrack(state.direction));
    if (!points?.length) {
      element.style.removeProperty("--drawer-snap-point-offset");
      return;
    }
    const offsets = restingOffsets(state, element, axis);
    const offset = offsets[Math.min(untrack(state.snapIndex), offsets.length - 1)] ?? 0;
    element.style.setProperty("--drawer-snap-point-offset", `${sign * offset}px`);
    if (!drag && axis === "y") setProgress(snapFade(offsets, offset));
  };
  effect(() => {
    state.snapIndex();
    state.snapPoints();
    state.direction();
    untrack(rest);
  });
  if (typeof ResizeObserver !== "undefined") {
    const resized = new ResizeObserver(rest);
    resized.observe(element);
    onCleanup(() => resized.disconnect());
  }

  // A page gesture pulling the drawer open moves it with the finger; the backdrop follows too and
  // both settle once the finger lets go.
  let pulling = false;
  effect(() => {
    const distance = state.opening();
    const { axis, sign } = axisOf(state.direction());
    untrack(() => {
      if (distance === null) {
        if (pulling) {
          pulling = false;
          setSwiping(false);
          setProgress(0);
        }
        return;
      }
      pulling = true;
      for (const part of parts) part.removeAttribute("data-starting-style");
      setSwiping(true);
      const size = sizeOf(element, axis);
      const movement = Math.max(0, size - distance);
      setMovement(element, axis, sign * movement);
      setProgress(size > 0 ? Math.min(1, movement / size) : 0);
    });
  });

  const along = (event: PointerEvent, axis: "x" | "y", sign: 1 | -1) =>
    sign *
    (axis === "y" ? event.clientY - (drag?.startY ?? 0) : event.clientX - (drag?.startX ?? 0));
  const across = (event: PointerEvent, axis: "x" | "y") =>
    Math.abs(
      axis === "y" ? event.clientX - (drag?.startX ?? 0) : event.clientY - (drag?.startY ?? 0),
    );

  const down = (event: PointerEvent) => {
    if (drag || !event.isPrimary || (event.pointerType === "mouse" && event.button !== 0)) return;
    const surface = event.currentTarget as HTMLElement;
    if (surface === backdrop && event.pointerType !== "touch") return;
    const target = event.target as Element | null;
    if (!target || target.closest(noSwipeSelector)) return;
    if (!untrack(popup.open)) return;
    const { axis } = axisOf(untrack(state.direction));
    const offsets = restingOffsets(state, element, axis);
    drag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      claimed: false,
      surface,
      offset: offsets[Math.min(untrack(state.snapIndex), offsets.length - 1)] ?? 0,
      offsets,
      size: sizeOf(element, axis),
      movement: 0,
      tracker: new VelocityTracker(),
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
  };

  const move = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const { axis, sign } = axisOf(untrack(state.direction));
    const delta = along(event, axis, sign);
    if (!drag.claimed) {
      const slop = drag.surface === backdrop ? BACKDROP_DRAG_SLOP : DRAG_SLOP;
      if (Math.max(Math.abs(delta), across(event, axis)) <= slop) return;
      // A drag across the axis, or one the content can still scroll, is not the drawer's.
      if (across(event, axis) > Math.abs(delta)) return release();
      const towardsEdge = delta > 0;
      if (axis === "x" && !towardsEdge) return release();
      const scroller = scrollerOf(event.target as Element, element, axis);
      const growing = !towardsEdge && drag.offset > 0;
      if (!growing && scroller && canScroll(scroller, axis, sign, towardsEdge)) return release();
      drag.claimed = true;
      setSwiping(true);
      try {
        drag.surface.setPointerCapture?.(event.pointerId);
      } catch {
        /* the pointer already ended */
      }
    }
    const position = drag.offset + delta;
    // A side drawer stays flush with its edge when pushed past fully open.
    drag.movement =
      axis === "x"
        ? Math.min(drag.size, Math.max(0, position)) - drag.offset
        : position < 0
          ? -drag.offset + damp(position)
          : delta;
    drag.tracker.add(delta);
    setMovement(element, axis, sign * drag.movement);
    const range = drag.size - drag.offset;
    setProgress(
      axis === "y" && drag.offsets.length > 1
        ? snapFade(drag.offsets, Math.min(drag.size, Math.max(0, position)))
        : range > 0
          ? Math.min(1, Math.max(0, drag.movement / range))
          : 0,
    );
  };

  const up = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (!drag.claimed) return release();
    const { axis } = axisOf(untrack(state.direction));
    const velocity = drag.tracker.velocity();
    const position = drag.offset + drag.movement;
    const { offsets, size } = drag;
    let target: number | "close";
    if (offsets.length <= 1) {
      target =
        drag.movement > size * CLOSE_SHARE ||
        (velocity > FLICK_VELOCITY && drag.movement > DRAG_SLOP)
          ? "close"
          : 0;
    } else if (Math.abs(velocity) > FLICK_VELOCITY && Math.abs(drag.movement) > DRAG_SLOP) {
      // A flick goes on to the nearest detent past where the finger let go, in the direction it
      // moved: towards the edge past the first one it closes, away from it past the last one it
      // rests fully open.
      const closing = velocity > 0;
      let nearest = closing ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
      target = closing ? "close" : offsets.indexOf(Math.min(...offsets));
      offsets.forEach((offset, i) => {
        const ahead = closing ? offset > position : offset < position;
        if (ahead && (closing ? offset < nearest : offset > nearest)) {
          nearest = offset;
          target = i;
        }
      });
    } else {
      // Otherwise the drawer rests at the nearest detent, or closes past the first.
      let best: number | "close" = "close";
      let distance = Math.abs(size - position);
      offsets.forEach((offset, i) => {
        if (Math.abs(offset - position) < distance) {
          distance = Math.abs(offset - position);
          best = i;
        }
      });
      target = best;
    }
    const remaining = target === "close" ? size - position : 0;
    setStrength(
      velocity > 0 && remaining > 0
        ? Math.min(1, Math.max(0.1, remaining / velocity / SETTLE_MS))
        : 1,
    );
    setSwiping(false);
    if (target === "close") {
      popup.setOpen(false, "swipe", event);
    } else {
      state.snapIndex.set(target);
    }
    // The ending style supplies the closed position. Reset the drag so a reopen during that
    // transition also rests at the fully open position.
    setMovement(element, axis, 0);
    setProgress(axis === "y" ? snapFade(offsets, offsets[state.snapIndex.peek()] ?? 0) : 0);
    release();
  };

  const cancel = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (drag.claimed) {
      const { axis } = axisOf(untrack(state.direction));
      setSwiping(false);
      setMovement(element, axis, 0);
      setProgress(axis === "y" ? snapFade(drag.offsets, drag.offset) : 0);
    }
    release();
  };

  // A finger the drawer has claimed must not also pan the page or the content.
  const touchMove = (event: TouchEvent) => {
    if (drag?.claimed && event.cancelable) event.preventDefault();
  };

  function release() {
    drag = undefined;
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", cancel);
  }

  for (const surface of swipeSurfaces) {
    surface.addEventListener("pointerdown", down);
    surface.addEventListener("touchmove", touchMove, { passive: false });
  }
  onCleanup(() => {
    for (const surface of swipeSurfaces) {
      surface.removeEventListener("pointerdown", down);
      surface.removeEventListener("touchmove", touchMove);
    }
    release();
  });
}

/**
 * A finger pulling a closed drawer open from somewhere else on the page, such as a swipe across
 * the page beside it. The caller decides when a drag is a pull; the drawer follows it and settles.
 */
export interface DrawerPull {
  /** Opens the drawer to follow a finger that went down at `startedAt` (an event `timeStamp`);
   * false when it is open already or does not open. */
  begin(event: Event, startedAt: number): boolean;
  /** The finger is `distance` px from where it went down, towards opening, at `event`. */
  follow(event: Event, distance: number): void;
  /** The finger lifted: the drawer stays open after a long enough pull or a flick, else closes. */
  finish(event: Event): void;
  /** The gesture was taken away: the drawer closes. */
  cancel(event: Event): void;
}

function drawerPull(state: DrawerState): DrawerPull {
  const { popup } = state;
  let tracker: VelocityTracker | null = null;
  const settle = () => {
    tracker = null;
    state.opening.set(null);
    const element = untrack(popup.popup);
    if (element) setMovement(element, axisOf(untrack(state.direction)).axis, 0);
  };
  return {
    begin(event, startedAt) {
      if (tracker || untrack(popup.open)) return false;
      popup.setOpen(true, "trigger", event);
      if (!untrack(popup.open)) return false;
      tracker = new VelocityTracker();
      // A quick flick may deliver only one move, so the initial contact counts too.
      tracker.add(0, startedAt);
      return true;
    },
    follow(event, distance) {
      if (!tracker) return;
      tracker.add(distance, event.timeStamp);
      // The first distance is published once opening has mounted the drawer: measured before
      // it is in the document, it would read as a zero-sized, fully open drawer.
      state.opening.set(Math.max(0, distance));
    },
    finish(event) {
      if (!tracker) return;
      const element = untrack(popup.popup);
      const size = element ? sizeOf(element, axisOf(untrack(state.direction)).axis) : 0;
      const distance = state.opening.peek() ?? 0;
      const opened =
        distance >= size * OPEN_SHARE ||
        (distance >= OPEN_FLICK_DISTANCE &&
          tracker.velocity(event.timeStamp) >= OPEN_FLICK_VELOCITY);
      if (!opened) popup.setOpen(false, "swipe", event);
      settle();
    },
    cancel(event) {
      if (!tracker) return;
      popup.setOpen(false, "swipe", event);
      settle();
    },
  };
}

type Slotted = { class?: string; children?: Child };

/** An icon action in a side Drawer's header row: 48px with a 20px icon. */
export const drawerHeaderActionClass = "size-12 [&_svg]:size-5";

/** A Drawer's header: content-gutter insets, clear of the close button's touch target. */
export function DrawerHeader(props: Slotted): Child {
  return (
    <div
      data-slot="drawer-header"
      class={cn(
        "flex flex-col gap-(--spacing-chrome) p-(--spacing-content-gutter) pr-[calc(var(--spacing-content-gutter)+var(--size-touch-target))]",
        props.class,
      )}
    >
      {props.children}
    </div>
  );
}

export function DrawerFooter(props: Slotted): Child {
  return (
    <div data-slot="drawer-footer" class={cn("mt-auto flex flex-col gap-2 p-4", props.class)}>
      {props.children}
    </div>
  );
}

export function DrawerTitle(props: Slotted): Child {
  const { popup } = currentDrawer("DrawerTitle");
  const id = `${popup.id}-title`;
  popup.titleId.set(id);
  return (
    <h2
      id={id}
      data-slot="drawer-title"
      class={cn(
        "font-heading text-title font-semibold tracking-[-0.01em] text-foreground",
        props.class,
      )}
    >
      {props.children}
    </h2>
  );
}

export function DrawerDescription(props: Slotted): Child {
  const { popup } = currentDrawer("DrawerDescription");
  const id = `${popup.id}-description`;
  popup.descriptionId.set(id);
  return (
    <p
      id={id}
      data-slot="drawer-description"
      class={cn("text-description text-muted-foreground", props.class)}
    >
      {props.children}
    </p>
  );
}
