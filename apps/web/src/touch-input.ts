import { mediaQuery } from "./ui/media";

/** A touch screen drives the page; styles use the same query for touch targets (DESIGN.md). */
export const COARSE_POINTER_QUERY = "(pointer: coarse)";

/**
 * Whether a touch screen drives the page. A touch screen wide enough for the desktop layout, such
 * as a tablet in landscape, keeps the touch behavior of compact screens: the Terminal keyboard
 * and fields that open the on-screen keyboard only when tapped.
 */
export function coarsePointer() {
  return mediaQuery(COARSE_POINTER_QUERY)();
}

let hardwareKeyboard = false;

/**
 * Tracks whether a hardware keyboard is typing: a key with a physical `code` since the last touch
 * or pen contact. On-screen keyboards report no `code`, and a mouse says nothing about which
 * keyboard types.
 */
export function installHardwareKeyboardState(documentRoot: Document = document) {
  const key = (event: KeyboardEvent) => {
    if (event.code) hardwareKeyboard = true;
  };
  const pointer = (event: PointerEvent) => {
    if (event.pointerType !== "mouse") hardwareKeyboard = false;
  };
  documentRoot.addEventListener("keydown", key, true);
  documentRoot.addEventListener("pointerdown", pointer, true);
  return () => {
    documentRoot.removeEventListener("keydown", key, true);
    documentRoot.removeEventListener("pointerdown", pointer, true);
    hardwareKeyboard = false;
  };
}

export function usingHardwareKeyboard() {
  return hardwareKeyboard;
}
