/** A panel anchored to its trigger on the menu layer: it opens at once and fades out. */
import type { Child } from "@stoa/view";
import type { JSX } from "@stoa/view/jsx-runtime";
import { cn } from "@/lib/utils";
import { Floating } from "./floating";
import {
  createPopup,
  currentPopup,
  type FocusOptions,
  type Popup,
  PopupProvider,
  type PopupRootProps,
  type TriggerProps,
  triggerProps,
} from "./popup";
import type { Anchor, PositionOptions } from "./position";

export function Popover(
  props: PopupRootProps & { children: Child | ((popup: Popup) => Child) },
): Child {
  const popup = createPopup(props);
  const children = props.children;
  return (
    <PopupProvider popup={popup}>
      {typeof children === "function" && children.length > 0
        ? (children as (popup: Popup) => Child)(popup)
        : (children as Child)}
    </PopupProvider>
  );
}

/** Makes its child the popover's trigger: `{(trigger) => <Button {...trigger}>…</Button>}`. */
export function PopoverTrigger(props: { children: (trigger: TriggerProps) => Child }): Child {
  const popup = currentPopup("PopoverTrigger");
  return props.children({ ...triggerProps(popup), "data-slot": "popover-trigger" } as TriggerProps);
}

export interface PopoverContentProps
  extends PositionOptions,
    FocusOptions,
    Omit<JSX.IntrinsicElements["div"], "class" | "children" | keyof PositionOptions> {
  class?: string;
  anchor?: () => Anchor | null | undefined;
  children: Child;
}

export function PopoverContent(props: PopoverContentProps): Child {
  const popup = currentPopup("PopoverContent");
  const {
    class: className,
    anchor,
    children,
    side,
    align,
    sideOffset,
    alignOffset,
    collisionPadding,
    initialFocus,
    finalFocus,
    ref,
    ...attributes
  } = props;
  let element: HTMLElement | undefined;
  return (
    <Floating
      popup={popup}
      anchor={anchor}
      side={side ?? "bottom"}
      align={align ?? "start"}
      sideOffset={sideOffset ?? 4}
      alignOffset={alignOffset ?? 0}
      collisionPadding={collisionPadding}
      // A popover opened by touch takes focus itself, so no field brings up the keyboard.
      initialFocus={initialFocus ?? ((method) => (method === "touch" ? element : true))}
      finalFocus={finalFocus}
    >
      {(popupProps) => (
        <div
          data-slot="popover-content"
          role="dialog"
          aria-labelledby={() => popup.titleId()}
          {...attributes}
          ref={(node) => {
            element = node;
            popupProps.ref(node);
            ref?.(node as HTMLDivElement);
          }}
          class={cn(
            "z-50 flex max-h-(--available-height) origin-(--transform-origin) flex-col overflow-hidden rounded-xl bg-popover/90 text-popover-foreground shadow-layer-popover backdrop-blur-xl backdrop-saturate-150 duration-fast ease-standard outline-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-98 data-closed:animate-out data-closed:fade-out-0 data-closed:duration-instant",
            className,
          )}
        >
          {children}
        </div>
      )}
    </Floating>
  );
}

export function PopoverTitle(props: { class?: string; children: Child }): Child {
  const popup = currentPopup("PopoverTitle");
  const id = `${popup.id}-title`;
  popup.titleId.set(id);
  return (
    <h2
      id={id}
      data-slot="popover-title"
      class={cn("text-title font-semibold tracking-[-0.01em]", props.class)}
    >
      {props.children}
    </h2>
  );
}

export function PopoverDescription(props: { class?: string; children: Child }): Child {
  return (
    <p
      data-slot="popover-description"
      class={cn("text-caption text-muted-foreground", props.class)}
    >
      {props.children}
    </p>
  );
}
