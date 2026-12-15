import { onCleanup, onRowMove } from "@stoa/view";

/** Turns `element` once a period, counted from the document's start so every ring turns together. */
export function rotateRing(element: HTMLElement | SVGSVGElement, periodMs: number) {
  if (!element.animate) return;
  const spin = element.animate(
    { transform: ["rotate(0deg)", "rotate(360deg)"] },
    { duration: periodMs, easing: "linear", iterations: Number.POSITIVE_INFINITY },
  );
  spin.startTime = 0;
  // WebKit can drop the composited animation on reinsertion while its JS clock keeps
  // running. Reattach the same animation at the document phase.
  onRowMove(() => {
    spin.cancel();
    spin.play();
    spin.startTime = 0;
  });
  onCleanup(() => spin.cancel());
}
