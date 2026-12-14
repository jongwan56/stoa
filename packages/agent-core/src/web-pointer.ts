function media(query: string): MediaQueryList | null {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia(query)
    : null;
}

const fine = media("(hover: hover) and (pointer: fine)");
const primary = media("(pointer: coarse)");

/** Whether the device has a mouse or trackpad that hovers. */
export function pointerCanHover(): boolean {
  return fine?.matches ?? false;
}

/** Whether the device's main pointer is a finger. */
export function primaryPointerIsTouch(): boolean {
  return primary?.matches ?? false;
}
