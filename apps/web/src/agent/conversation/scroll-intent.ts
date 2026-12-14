import { WEB_SCROLLBAR_SIZE_PX } from "@stoa/agent-core/scrollbar-layout";

export const SCROLL_STEP_PX = 1;

type Pointer =
  | { id: number; kind: "gutter" }
  | {
      id: number;
      kind: "middle";
      y: number;
      expiry?: number;
    };

function editable(target: EventTarget | null) {
  const element =
    target instanceof Element ? target.closest("input, textarea, [contenteditable]") : null;
  if (!element) return false;
  return (
    element.matches("input, textarea") ||
    element.getAttribute("contenteditable")?.toLowerCase() !== "false"
  );
}

function canReachFeed(target: EventTarget | null, feed: HTMLElement) {
  for (
    let el = target instanceof Element ? target : null;
    el && el !== feed;
    el = el.parentElement
  ) {
    if (!(el instanceof HTMLElement) || el.scrollTop <= 0 || el.scrollHeight <= el.clientHeight)
      continue;
    const axis = window.getComputedStyle(el).overflowY;
    if (axis === "auto" || axis === "scroll") return false;
  }
  return true;
}

function overScrollbar(event: PointerEvent, feed: HTMLElement) {
  if (event.target !== feed || feed.scrollHeight <= feed.clientHeight) return false;
  const { left, right } = feed.getBoundingClientRect();
  const size = Math.max(feed.offsetWidth - feed.clientWidth, WEB_SCROLLBAR_SIZE_PX);
  return window.getComputedStyle(feed).direction === "rtl"
    ? event.clientX - left <= size
    : right - event.clientX <= size;
}

export function listenForScrollIntent(
  feed: HTMLElement,
  { onScroll, atHistoryStart }: { onScroll: () => void; atHistoryStart: () => void },
) {
  const events = new AbortController();
  const passive = { passive: true, signal: events.signal };
  let pointer: Pointer | null = null;
  // Where the finger went down, and where it was last.
  let touchStart: { x: number; y: number } | undefined;
  let lastTouch: number | undefined;
  // An input that asked the list to go up (the wheel, a key, a finger), which the list has not
  // moved up for yet. A busy page draws the scroll it causes frames later, however long they take;
  // the list's next move up is that scroll.
  let upwardInput = false;

  function forgetPointer() {
    if (pointer?.kind === "middle" && pointer.expiry !== undefined)
      window.cancelAnimationFrame(pointer.expiry);
    pointer = null;
  }

  function upward(target: EventTarget | null) {
    if (!canReachFeed(target, feed)) return;
    // At the top, the input moves nothing.
    if (feed.scrollTop <= SCROLL_STEP_PX) atHistoryStart();
    else upwardInput = true;
  }

  function notUpward() {
    upwardInput = false;
  }

  // Captured, so the list reads which way it moved before anything inside it reacts.
  feed.addEventListener("scroll", onScroll, { ...passive, capture: true });
  feed.addEventListener(
    "wheel",
    (event) => {
      // A sideways swipe moves what scrolls sideways, not the list.
      if (event.ctrlKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      if (event.deltaY < 0) upward(event.target);
      else if (event.deltaY > 0) notUpward();
    },
    passive,
  );
  feed.addEventListener(
    "keydown",
    (event) => {
      if (editable(event.target)) return;
      if (
        event.key === "ArrowUp" ||
        event.key === "PageUp" ||
        event.key === "Home" ||
        (event.key === " " && event.shiftKey)
      )
        upward(event.target);
      else if (
        event.key === "ArrowDown" ||
        event.key === "PageDown" ||
        event.key === "End" ||
        event.key === " "
      )
        notUpward();
    },
    passive,
  );

  feed.addEventListener(
    "pointerdown",
    (event) => {
      forgetPointer();
      if (event.pointerType !== "mouse" || !event.isPrimary || editable(event.target)) return;
      if (event.button === 0 && overScrollbar(event, feed))
        pointer = { id: event.pointerId, kind: "gutter" };
      if (event.button === 1) pointer = { id: event.pointerId, kind: "middle", y: event.clientY };
    },
    passive,
  );
  window.addEventListener(
    "pointermove",
    (event) => {
      const moving = pointer;
      if (moving?.kind !== "middle" || moving.id !== event.pointerId) return;
      const previous = moving.y;
      moving.y = event.clientY;
      if (moving.y >= previous - SCROLL_STEP_PX) return;
      if (moving.expiry !== undefined) window.cancelAnimationFrame(moving.expiry);
      moving.expiry = window.requestAnimationFrame(() => {
        if (pointer === moving) pointer = null;
      });
    },
    passive,
  );
  window.addEventListener(
    "pointerup",
    (event) => {
      if (pointer?.id === event.pointerId && pointer.kind === "gutter") forgetPointer();
    },
    passive,
  );
  window.addEventListener(
    "pointercancel",
    (event) => {
      if (pointer?.id === event.pointerId) forgetPointer();
    },
    passive,
  );
  window.addEventListener("blur", forgetPointer, passive);

  feed.addEventListener(
    "touchstart",
    (event) => {
      const touch = event.touches[0];
      if (!touch) return;
      touchStart = { x: touch.clientX, y: touch.clientY };
      lastTouch = touch.clientY;
    },
    passive,
  );
  feed.addEventListener(
    "touchmove",
    (event) => {
      const touch = event.touches[0];
      if (!touch) return;
      const last = lastTouch;
      lastTouch = touch.clientY;
      if (last === undefined || !touchStart) return;
      // A sideways swipe moves what scrolls sideways, not the list.
      if (Math.abs(touch.clientX - touchStart.x) > Math.abs(touch.clientY - touchStart.y)) {
        notUpward();
        return;
      }
      if (touch.clientY > last + SCROLL_STEP_PX) upward(event.target);
      else if (touch.clientY < last - SCROLL_STEP_PX) notUpward();
    },
    passive,
  );
  function endTouch() {
    touchStart = undefined;
    lastTouch = undefined;
  }
  feed.addEventListener("touchend", endTouch, passive);
  feed.addEventListener("touchcancel", endTouch, passive);

  return {
    /** Whether the reader moved the list up, which it just did: a gutter or middle-button drag is
     * under way, or an input asked it to go up, which then counts no more. */
    tookUpward() {
      const input = upwardInput;
      upwardInput = false;
      return (
        pointer?.kind === "gutter" ||
        (pointer?.kind === "middle" && pointer.expiry !== undefined) ||
        input
      );
    },
    /** The list follows its end again: an earlier input it never moved for explains nothing now. */
    forget: notUpward,
    dispose() {
      events.abort();
      forgetPointer();
    },
  };
}
