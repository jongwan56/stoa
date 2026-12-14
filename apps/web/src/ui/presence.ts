/**
 * Keeps a popup in the DOM while it animates in and out. Elements registered with `attach` get
 * `data-open` or `data-closed`, `data-starting-style` for their first frame and
 * `data-ending-style` while they close; the popup leaves the DOM once their animations finish.
 */
import { type Accessor, effect, onCleanup, signal, untrack } from "@stoa/view";

export interface Presence {
  /** Whether the popup is in the DOM: open, or still animating its close. */
  mounted: Accessor<boolean>;
  /** Registers an element whose state attributes follow the popup's. */
  attach: (element: Element) => void;
}

export function presence(open: Accessor<boolean>): Presence {
  const mounted = signal(untrack(open));
  const elements = new Set<Element>();
  let generation = 0;
  let frame = 0;

  const markOpen = (element: Element, starting: boolean) => {
    element.removeAttribute("data-closed");
    element.removeAttribute("data-ending-style");
    element.setAttribute("data-open", "");
    if (starting) element.setAttribute("data-starting-style", "");
  };

  effect(() => {
    const isOpen = open();
    const current = ++generation;
    untrack(() => {
      if (isOpen) {
        mounted.set(true);
        for (const element of elements) markOpen(element, false);
        return;
      }
      if (!mounted.peek()) return;
      if (elements.size === 0) {
        mounted.set(false);
        return;
      }
      for (const element of elements) {
        element.removeAttribute("data-open");
        element.removeAttribute("data-starting-style");
        element.setAttribute("data-closed", "");
        element.setAttribute("data-ending-style", "");
      }
      void finished([...elements]).then(() => {
        if (current === generation) mounted.set(false);
      });
    });
  });

  onCleanup(() => cancelAnimationFrame(frame));

  return {
    mounted,
    attach(element) {
      elements.add(element);
      onCleanup(() => elements.delete(element));
      markOpen(element, true);
      // Two frames: the first paints the starting style, the second transitions away from it.
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => element.removeAttribute("data-starting-style"));
      });
    },
  };
}

/**
 * Resolves once every running animation and transition on the elements and inside them ends. One
 * that never ends, such as a spinner inside, is not waited for.
 */
async function finished(elements: Element[]): Promise<void> {
  // Let the closed state's styles start their animations first.
  await new Promise((resolve) => requestAnimationFrame(resolve));
  const animations = elements
    .flatMap((element) =>
      typeof element.getAnimations === "function" ? element.getAnimations({ subtree: true }) : [],
    )
    .filter((animation) => animation.effect?.getTiming().iterations !== Number.POSITIVE_INFINITY);
  await Promise.allSettled(animations.map((animation) => animation.finished));
}
