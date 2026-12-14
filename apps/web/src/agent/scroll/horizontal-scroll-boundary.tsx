import { type Accessor, onCleanup, signal } from "@stoa/view";

export interface HiddenEdges {
  left: boolean;
  right: boolean;
}

/** Less than this past an end still counts as at the end, for subpixel scrolling. */
const SLACK = 1;

/**
 * Which sides of a horizontal scroller hide some of its content, kept current as it scrolls and as
 * it or its `content` change size, in either writing direction. Marks the scroller with
 * `data-scroll-left` and `data-scroll-right` so `.scroll-edges-x` (styles.css) fades hidden edges.
 */
export function attachHiddenEdges(
  scroller: HTMLElement,
  content?: HTMLElement,
): Accessor<HiddenEdges> {
  const edges = signal<HiddenEdges>(
    { left: false, right: false },
    { equals: (a, b) => a.left === b.left && a.right === b.right },
  );
  let rightToLeft = false;
  const measure = () => {
    const room = Math.max(0, scroller.scrollWidth - scroller.clientWidth);
    const along = Math.min(room, Math.abs(scroller.scrollLeft));
    const before = along > SLACK;
    const after = room - along > SLACK;
    const next = rightToLeft ? { left: after, right: before } : { left: before, right: after };
    scroller.toggleAttribute("data-scroll-left", next.left);
    scroller.toggleAttribute("data-scroll-right", next.right);
    edges.set(next);
  };
  const resized = () => {
    rightToLeft = getComputedStyle(scroller).direction === "rtl";
    measure();
  };
  resized();
  const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(resized);
  sizes?.observe(scroller);
  if (content) sizes?.observe(content);
  scroller.addEventListener("scroll", measure, { passive: true });
  onCleanup(() => {
    sizes?.disconnect();
    scroller.removeEventListener("scroll", measure);
    scroller.removeAttribute("data-scroll-left");
    scroller.removeAttribute("data-scroll-right");
  });
  return edges;
}
