import { act } from "./act";

/** Points at `element` the way a mouse does and returns the app tooltip it opens, if any. */
export async function hoverHint(element: Element, waitMs = 800) {
  await act(async () => {
    element.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
    element.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    element.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    element.dispatchEvent(new MouseEvent("mouseenter"));
    element.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    element.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }));
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  });
  return document.querySelector('[data-slot="tooltip-content"]')?.textContent ?? null;
}
