/** A popup placed against an anchor in a portal, kept in the DOM while it animates. */
import { type Child, effect, onCleanup, Portal, Show } from "@stoa/view";
import { attachPart, attachPopup, type FocusOptions, type Popup } from "./popup";
import { type Anchor, type PositionOptions, position } from "./position";

export interface FloatingProps extends PositionOptions, FocusOptions {
  popup: Popup;
  /** What the popup is placed against; the trigger by default. */
  anchor?: () => Anchor | null | undefined;
  positionerClass?: string;
  /** Places the popup itself, instead of beside the anchor; returns what stops it. */
  place?: (positioner: HTMLElement, popup: HTMLElement, anchor: Anchor) => () => void;
  /**
   * A modal popup covers the page with a clear backdrop while it is open, so the page under it
   * takes no hover or press; `"trigger"` leaves a hole over the trigger, which stays pressable.
   */
  backdrop?: "full" | "trigger";
  /** Draws the popup; spread `popupProps` onto its element. */
  children: (popupProps: { ref: (element: HTMLElement) => void }) => Child;
}

export function Floating(props: FloatingProps): Child {
  const { popup } = props;
  return (
    <Show when={popup.presence.mounted}>
      <Portal>
        {props.backdrop ? (
          <div
            role="presentation"
            data-base-ui-inert=""
            inert={() => !popup.open()}
            style={() => {
              const trigger = props.backdrop === "trigger" ? popup.trigger() : null;
              const rect = trigger?.getBoundingClientRect();
              return {
                position: "fixed",
                inset: "0px",
                "user-select": "none",
                "-webkit-user-select": "none",
                "clip-path": rect
                  ? `polygon(0% 0%,100% 0%,100% 100%,0% 100%,0% 0%,${rect.left}px ${rect.top}px,${rect.left}px ${rect.bottom}px,${rect.right}px ${rect.bottom}px,${rect.right}px ${rect.top}px,${rect.left}px ${rect.top}px)`
                  : undefined,
              };
            }}
          />
        ) : null}
        <div
          class={props.positionerClass ?? "isolate z-50 outline-none"}
          // A popup on its way out takes no press or focus, as Base UI's: a press meant for what it
          // uncovers reaches that.
          inert={() => !popup.open()}
          ref={(positioner) => {
            effect(() => {
              positioner.style.pointerEvents = popup.open() ? "" : "none";
            });
            attachPart(popup, positioner, { animated: false });
            const element = positioner.firstElementChild as HTMLElement | null;
            const anchor = props.anchor?.() ?? popup.trigger.peek();
            if (!element || !anchor) return;
            onCleanup(
              props.place
                ? props.place(positioner, element, anchor)
                : position(positioner, element, anchor, props),
            );
          }}
        >
          {props.children({
            ref: (element) =>
              attachPopup(popup, element, {
                initialFocus: props.initialFocus,
                finalFocus: props.finalFocus,
              }),
          })}
        </div>
      </Portal>
    </Show>
  );
}
