import { onCleanup } from "@stoa/view";

/** Turns `element` once a period, counted from the document's start so every ring turns together. */
export function rotateRing(element: HTMLElement | SVGSVGElement, periodMs: number) {
  if (!element.animate) return;
  const spin = element.animate(
    { transform: ["rotate(0deg)", "rotate(360deg)"] },
    { duration: periodMs, easing: "linear", iterations: Number.POSITIVE_INFINITY },
  );
  spin.startTime = 0;
  onCleanup(() => spin.cancel());
  return spin;
}
