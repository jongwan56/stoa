import { type Signal, signal } from "@stoa/view/reactive";

let present: Signal<boolean> | undefined;

/**
 * Whether this device seems to have a hardware keyboard: it has a fine hovering pointer, or a key
 * was pressed with a modifier, which an on-screen keyboard does not do. Detection starts at the
 * first read; read in a view, the answer is followed reactively.
 */
export function hardwareKeyboardPresent(): boolean {
  if (present) return present();
  const browser = typeof window === "undefined" ? null : window;
  const finePointer = browser?.matchMedia?.("(hover: hover) and (pointer: fine)") ?? null;
  let keyboardSeen = false;
  const followed = signal(finePointer?.matches === true);
  const update = () => followed.set(keyboardSeen || finePointer?.matches === true);
  const detect = (event: KeyboardEvent) => {
    if (!event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) return;
    keyboardSeen = true;
    browser?.removeEventListener("keydown", detect, true);
    update();
  };
  browser?.addEventListener("keydown", detect, true);
  finePointer?.addEventListener("change", update);
  present = followed;
  return followed();
}
