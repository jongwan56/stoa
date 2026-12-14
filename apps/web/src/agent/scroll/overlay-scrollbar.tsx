import {
  isUserScroll,
  OVERLAY_SCROLLBAR_FADE_IN_MS,
  OVERLAY_SCROLLBAR_FADE_OUT_MS,
  OVERLAY_SCROLLBAR_HIDE_DELAY_MS,
  type OverlayScrollbarScrollSample,
} from "@stoa/agent-core/components/ui/overlay-scrollbar/visibility";
import {
  computeOverlayScrollbarGeometry,
  scrollOffsetFromThumbDrag,
  WEB_SCROLLBAR_RESTING_OPACITY,
  WEB_SCROLLBAR_SIZE_PX,
} from "@stoa/agent-core/scrollbar-layout";
import { type Accessor, type Child, effect, onCleanup, Show, signal, untrack } from "@stoa/view";
import { mediaQuery } from "@/ui/media";

/** The width of the strip that takes a pointer on the thumb. */
const GRIP_WIDTH = 12;

type Sample = OverlayScrollbarScrollSample;

const sampleOf = (box: HTMLElement, tailSlack = 0): Sample => ({
  offset: Math.max(0, box.scrollTop),
  viewportSize: box.clientHeight,
  contentSize: Math.max(box.clientHeight, box.scrollHeight - tailSlack),
});

const sameSample = (a: Sample, b: Sample) =>
  a.offset === b.offset && a.viewportSize === b.viewportSize && a.contentSize === b.contentSize;

/**
 * The thin scrollbar drawn over the right edge of a list (the conversation, the explorer) in place
 * of the browser's: a 4px `muted-foreground` thumb, hidden at rest. The reader scrolling shows it
 * at 40%, pointing at or dragging it shows it fully, and a second after the last of these it fades
 * out. A list that only moves to follow new output at its end does not show it, and readers who
 * asked for less motion see it come and go without fading. Dragging the thumb toward the top tells
 * `onUserScrollUp` once.
 */
export function OverlayScrollbar(props: {
  /** The list that scrolls, once it is drawn. */
  scroller: Accessor<HTMLElement | null>;
  /** Trailing tile-alignment slack excluded from the logical content height. */
  tailSlack?(): number;
  onUserScrollUp(): void;
}): Child {
  const sample = signal<Sample>(
    { offset: 0, viewportSize: 0, contentSize: 0 },
    { equals: sameSample },
  );
  const recent = signal(false);
  const pointed = signal(false);
  const held = signal(false);
  const still = mediaQuery("(prefers-reduced-motion: reduce)");
  let fade: ReturnType<typeof setTimeout> | undefined;
  let drag: AbortController | undefined;
  const reveal = () => {
    clearTimeout(fade);
    recent.set(true);
    fade = setTimeout(() => recent.set(false), OVERLAY_SCROLLBAR_HIDE_DELAY_MS);
  };
  onCleanup(() => {
    clearTimeout(fade);
    drag?.abort();
  });

  effect(() => {
    const box = props.scroller();
    if (!box) return;
    let last: Sample | null = null;
    const slack = () => props.tailSlack?.() ?? 0;
    const measure = () => {
      const next = sampleOf(box, slack());
      sample.set(next);
      return next;
    };
    const scrolled = () => {
      const next = measure();
      if (isUserScroll(last, next)) reveal();
      last = next;
    };
    measure();
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    sizes?.observe(box);
    if (box.firstElementChild) sizes?.observe(box.firstElementChild);
    box.addEventListener("scroll", scrolled, { passive: true });
    onCleanup(() => {
      sizes?.disconnect();
      box.removeEventListener("scroll", scrolled);
    });
  });

  const grab = (event: PointerEvent) => {
    const box = untrack(props.scroller);
    if (!box || drag || event.button !== 0 || event.isPrimary === false) return;
    event.preventDefault();
    event.stopPropagation();
    const { pointerId, clientY: from } = event;
    const slack = () => props.tailSlack?.() ?? 0;
    const start = sampleOf(box, slack()).offset;
    let previous = start;
    let toldUp = false;
    const listening = new AbortController();
    drag = listening;
    held.set(true);
    const options = { signal: listening.signal };
    const end = () => {
      listening.abort();
      drag = undefined;
      held.set(false);
      reveal();
    };
    window.addEventListener(
      "pointermove",
      (move) => {
        if (move.pointerId !== pointerId) return;
        const { maxScrollOffset, maxThumbOffset } = computeOverlayScrollbarGeometry(
          sampleOf(box, slack()),
        );
        const offset = scrollOffsetFromThumbDrag({
          startOffset: start,
          dragDelta: move.clientY - from,
          maxScrollOffset,
          maxThumbOffset,
        });
        if (offset < previous && !toldUp) {
          toldUp = true;
          props.onUserScrollUp();
        }
        previous = offset;
        box.scrollTop = offset;
      },
      options,
    );
    const lifted = (up: PointerEvent) => {
      if (up.pointerId === pointerId) end();
    };
    window.addEventListener("pointerup", lifted, options);
    window.addEventListener("pointercancel", lifted, options);
    window.addEventListener("blur", end, options);
  };

  const thumb = () => computeOverlayScrollbarGeometry(sample());
  const emphasized = () => pointed() || held();
  const shown = () => recent() || emphasized();
  return (
    <Show when={() => thumb().isVisible}>
      <div
        class="pointer-events-none absolute inset-y-0 right-0 z-10"
        data-testid="workspace-overlay-scrollbar"
        style={{ width: `${WEB_SCROLLBAR_SIZE_PX}px` }}
      >
        <div
          data-testid="workspace-overlay-scrollbar-grab"
          class="pointer-events-auto absolute top-0 grid touch-none select-none place-items-center"
          style={() => ({
            right: `${(WEB_SCROLLBAR_SIZE_PX - GRIP_WIDTH) / 2}px`,
            width: `${GRIP_WIDTH}px`,
            height: `${thumb().thumbSize}px`,
            transform: `translateY(${thumb().thumbOffset}px)`,
            cursor: held() ? "grabbing" : "grab",
          })}
          onPointerDown={grab}
          onPointerEnter={(event) => {
            if (event.pointerType !== "touch") pointed.set(true);
          }}
          onPointerLeave={(event) => {
            if (event.pointerType === "touch") return;
            pointed.set(false);
            reveal();
          }}
        >
          <div
            data-testid="workspace-overlay-scrollbar-thumb"
            data-emphasized={() => (emphasized() ? "true" : undefined)}
            class="pointer-events-none h-full rounded-full bg-muted-foreground ease-out"
            style={() => ({
              width: `${WEB_SCROLLBAR_SIZE_PX - 4}px`,
              opacity: emphasized() ? 1 : shown() ? WEB_SCROLLBAR_RESTING_OPACITY : 0,
              "transition-property": "opacity",
              "transition-duration": still()
                ? "0ms"
                : `${shown() ? OVERLAY_SCROLLBAR_FADE_IN_MS : OVERLAY_SCROLLBAR_FADE_OUT_MS}ms`,
            })}
          />
        </div>
      </div>
    </Show>
  );
}
