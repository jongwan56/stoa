import { type Accessor, type Child, onCleanup, untrack } from "@stoa/view";
import { cn } from "@/lib/utils";
import { Button as StoaButton, type Variant } from "@/ui/button";
import { pressHandlers } from "../controls/button";

const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP = 10;

const px = (value: number) => `${value}px`;

/**
 * A round toolbar button the size of the toolbar's disc: Stoa's Button, kept at its drawn size
 * on touch screens and pressed across the touch target. `onLongPress` runs when a pointer holds it
 * still for half a second; the click that ends that hold does nothing more.
 */
export function DiscButton(props: {
  label: Accessor<string>;
  size: Accessor<number>;
  variant: Variant | Accessor<Variant>;
  disabled?: Accessor<boolean>;
  press?: Accessor<((event: MouseEvent) => void) | undefined>;
  longPress?: Accessor<(() => void) | undefined>;
  keepInputFocus?: Accessor<boolean>;
  class?: Accessor<string>;
  testID?: string;
  ref?(element: HTMLButtonElement): void;
  attributes?: Record<string, unknown>;
  children: Child;
}): Child {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let from: { x: number; y: number } | null = null;
  let heldLong = false;
  let byTouch = false;
  const cancelHold = () => {
    clearTimeout(timer);
    timer = undefined;
    from = null;
  };
  onCleanup(cancelHold);
  const pressed = pressHandlers({
    onPress: (event) => untrack(() => props.press?.())?.(event as MouseEvent),
  });
  return (
    <StoaButton
      {...props.attributes}
      {...pressed}
      ref={props.ref}
      variant={props.variant}
      size="icon"
      touch="reach"
      disabled={() => props.disabled?.() ?? false}
      aria-label={props.label}
      data-testid={props.testID}
      style={() => ({ width: px(props.size()), height: px(props.size()) })}
      class={() => cn("rounded-full p-0", props.class?.())}
      onPointerDown={(event: PointerEvent) => {
        if (event.isPrimary && event.button === 0 && props.keepInputFocus?.())
          event.preventDefault();
        const hold = untrack(() => props.longPress?.());
        if (!hold || !event.isPrimary || event.button !== 0) return;
        cancelHold();
        heldLong = false;
        byTouch = event.pointerType === "touch";
        from = { x: event.clientX, y: event.clientY };
        timer = setTimeout(() => {
          timer = undefined;
          heldLong = true;
          hold();
        }, LONG_PRESS_MS);
      }}
      onPointerMove={(event: PointerEvent) => {
        if (from && Math.hypot(event.clientX - from.x, event.clientY - from.y) > LONG_PRESS_SLOP)
          cancelHold();
      }}
      onPointerUp={cancelHold}
      onPointerCancel={cancelHold}
      onContextMenu={(event: MouseEvent) => {
        // A long press on a touch screen does not open the system's menu as well.
        if (byTouch && untrack(() => props.longPress?.())) event.preventDefault();
      }}
      onClick={(event: MouseEvent) => {
        if (!heldLong) return pressed.onClick(event);
        heldLong = false;
        event.stopPropagation();
        event.preventDefault();
      }}
    >
      {props.children}
    </StoaButton>
  );
}
