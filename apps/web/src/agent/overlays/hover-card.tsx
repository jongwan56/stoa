/**
 * A card of details that opens over its trigger while a pointer is on it, on Stoa's Popover.
 * The pointer opens it at once and may cross from the trigger to the card; once it leaves both and
 * the way between them the card closes 100ms later. Keyboard focus inside either keeps it open, and
 * Enter, Space or the down arrow on the trigger opens it and moves focus to the card's first
 * control. It closes when the trigger scrolls, the window changes size or a press lands elsewhere,
 * and another card opening closes it. While open it is an overlay of the Pane, whose registry
 * offers it Escape: it closes and gives focus back to the trigger.
 */
import { createHoverSafeZoneTracker } from "@stoa/agent-core/hover-corridor";
import { isComposingKey } from "@stoa/agent-core/input-keyboard";
import { openPaneOverlay } from "@stoa/agent-core/overlays";
import {
  type Accessor,
  type Child,
  effect,
  type MaybeAccessor,
  onCleanup,
  read,
  signal,
  untrack,
} from "@stoa/view";
import { Popover, PopoverContent } from "@/ui/popover";
import type { Popup } from "@/ui/popup";
import type { Align, Side } from "@/ui/position";

/** The card's layer among the Pane's overlays. */
const PANE_LAYER = 10;
/** How long the card stays once the pointer has left it and its trigger. */
const LINGER_MS = 100;
const OPENING_KEYS = new Set(["ArrowDown", "Enter", " "]);
const FIRST_CONTROL = 'button, [role="button"][tabindex="0"], a[href], input, [tabindex="0"]';

/** Closes the card open now, so opening another one closes it. */
let closeOpenCard: (() => void) | undefined;

/** The open card as its owner and tests see it. */
export interface HoverCardHandle {
  open: Accessor<boolean>;
  /** Closes the card for an Escape and answers whether it took the key. */
  escape(event: { key: string; preventDefault(): void }): boolean;
}

export interface HoverCardProps {
  disabled?: MaybeAccessor<boolean>;
  side?: Side;
  align?: Align;
  /** The gap to the trigger in px, 4 unless given. */
  offset?: number;
  role?: string;
  /** The card's accessible name. */
  label?: string;
  testID?: string;
  /** What the card shows. */
  content?: Child;
  /** The card's element, as it is drawn. */
  contentRef?: (element: HTMLElement) => void;
  handle?: (card: HoverCardHandle) => void;
  /** Draws the trigger: give its element to `trigger`. */
  children: (trigger: (element: HTMLElement) => void) => Child;
}

export function HoverCard(props: HoverCardProps): Child {
  const open = signal(false);
  const disabled = () => read(props.disabled ?? false);
  let anchor: HTMLElement | null = null;
  let card: HTMLElement | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let focusFrame = 0;
  /** Whether the focus that came in last was a keyboard's. */
  let keyboardFocus = false;

  const stay = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const close = () => {
    stay();
    cancelAnimationFrame(focusFrame);
    open.set(false);
  };
  const show = () => {
    stay();
    if (untrack(disabled)) return;
    if (closeOpenCard !== close) closeOpenCard?.();
    closeOpenCard = close;
    open.set(true);
  };
  const within = (node: Node | null) =>
    Boolean(node && (anchor?.contains(node) || card?.contains(node)));
  const heldByKeyboard = () => {
    const focused = document.activeElement;
    return Boolean(focused?.matches(":focus-visible") && within(focused));
  };
  const drift = () => {
    if (timer !== undefined || heldByKeyboard()) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!heldByKeyboard()) close();
    }, LINGER_MS);
  };
  const focusIn = (event: FocusEvent) => {
    const target = event.target as Element | null;
    keyboardFocus = Boolean(target?.matches(":focus-visible"));
    if (anchor?.contains(target)) show();
    else stay();
  };
  const focusOut = (event: FocusEvent) => {
    if (keyboardFocus && !within(event.relatedTarget as Node | null)) drift();
  };

  effect(() => {
    if (disabled()) untrack(close);
  });
  onCleanup(() => {
    close();
    if (closeOpenCard === close) closeOpenCard = undefined;
  });

  // While open: the pointer's way between trigger and card, and what moves the trigger away.
  effect(() => {
    if (!open()) return;
    const pointer = createHoverSafeZoneTracker({
      getTriggerRect: () => anchor?.getBoundingClientRect() ?? null,
      getContentRect: () => card?.getBoundingClientRect() ?? null,
      onEnterSafeZone: stay,
      onLeaveSafeZone: drift,
    });
    const listening = new AbortController();
    const { signal: until } = listening;
    document.addEventListener(
      "pointermove",
      (event) => pointer.pointerMoved(event.clientX, event.clientY),
      { signal: until },
    );
    window.addEventListener(
      "pointerout",
      (event) => {
        if (!event.relatedTarget) pointer.pointerLeftWindow();
      },
      { signal: until },
    );
    window.addEventListener("blur", pointer.windowBlurred, { signal: until });
    window.addEventListener("resize", close, { signal: until });
    document.addEventListener(
      "scroll",
      (event) => {
        if (event.target instanceof Node && event.target.contains(anchor)) close();
      },
      { signal: until, capture: true },
    );
    onCleanup(() => {
      listening.abort();
      if (closeOpenCard === close) closeOpenCard = undefined;
    });
  });

  const handle: HoverCardHandle = {
    open,
    escape(event) {
      if (!anchor || untrack(disabled) || !untrack(open) || event.key !== "Escape") return false;
      event.preventDefault();
      if (within(document.activeElement)) anchor.focus();
      close();
      return true;
    },
  };
  // While open it is an overlay of the Pane, which offers it the keys first.
  effect(() => {
    if (!open() || disabled()) return;
    onCleanup(openPaneOverlay({ layer: PANE_LAYER, takeKey: (event) => handle.escape(event) }));
  });
  props.handle?.(handle);

  return (
    <Popover
      open={open}
      onOpenChange={(next, details) => {
        if (next) return;
        // Escape comes through the Pane's registry, and focus leaving is the card's own to judge.
        if (details.reason === "escape" || details.reason === "focus-out") details.cancel();
        else close();
      }}
    >
      {(popup: Popup) => [
        props.children((element) => {
          anchor = element;
          popup.trigger.set(element);
          const keyDown = (event: KeyboardEvent) => {
            if (event.defaultPrevented || isComposingKey(event)) return;
            if (untrack(disabled) || document.activeElement !== element) return;
            if (!OPENING_KEYS.has(event.key)) return;
            event.preventDefault();
            show();
            cancelAnimationFrame(focusFrame);
            focusFrame = requestAnimationFrame(() =>
              card?.querySelector<HTMLElement>(FIRST_CONTROL)?.focus(),
            );
          };
          // Moving from the trigger onto the card is staying, as the way between them is.
          const leave = (event: PointerEvent) => {
            if (!popup.layer.contains(event.relatedTarget as Node | null)) drift();
          };
          element.addEventListener("pointerenter", show);
          element.addEventListener("pointerleave", leave);
          element.addEventListener("focusin", focusIn);
          element.addEventListener("focusout", focusOut);
          element.addEventListener("keydown", keyDown);
          onCleanup(() => {
            element.removeEventListener("pointerenter", show);
            element.removeEventListener("pointerleave", leave);
            element.removeEventListener("focusin", focusIn);
            element.removeEventListener("focusout", focusOut);
            element.removeEventListener("keydown", keyDown);
            if (anchor === element) anchor = null;
            if (popup.trigger.peek() === element) popup.trigger.set(null);
          });
        }),
        <PopoverContent
          side={props.side ?? "top"}
          align={props.align ?? "center"}
          sideOffset={props.offset ?? 4}
          role={props.role ?? "dialog"}
          aria-label={props.label}
          data-testid={props.testID}
          initialFocus={false}
          finalFocus={false}
          onFocusIn={focusIn}
          onFocusOut={focusOut}
          ref={(element) => {
            card = element;
            onCleanup(() => {
              if (card === element) card = null;
            });
            props.contentRef?.(element);
          }}
        >
          {props.content}
        </PopoverContent>,
      ]}
    </Popover>
  );
}
