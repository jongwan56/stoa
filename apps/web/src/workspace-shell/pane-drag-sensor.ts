/**
 * Picks a Pane up by its header: a pointer that moves past a few pixels, or Space or Enter on the
 * focused header followed by arrow keys. A drag ends on release (Space, Enter or Tab for the
 * keyboard) and is cancelled by Escape, a resize or the page being hidden. Once a pointer drag
 * starts it takes text selection away and swallows the click its release makes.
 */

export const PANE_DRAG_DISTANCE = 6;

export interface PaneDragHandlers {
  /** The drag starts: at the pointer, or with no point from the keyboard. */
  start(point: { x: number; y: number } | null): void;
  /** The pointer moved while dragging. */
  move(point: { x: number; y: number }): void;
  /** An arrow key while dragging from the keyboard; true when it moved somewhere. */
  key(code: string): boolean;
  /** Dropped where the pointer is, or where the keyboard moved it. */
  end(point: { x: number; y: number } | null): void;
  cancel(): void;
}

const KEYBOARD_START = ["Space", "Enter"];
const KEYBOARD_END = ["Space", "Enter", "Tab"];
const ARROWS = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"];

interface Session {
  handlers: PaneDragHandlers;
  stop(): void;
}

let session: Session | null = null;

/** Ends the drag these handlers run, if any, as when the canvas it started on goes away. */
export function stopPaneDrag(handlers: PaneDragHandlers) {
  if (session?.handlers === handlers) session.stop();
}

function preventDefault(event: Event) {
  event.preventDefault();
}

function stopPropagation(event: Event) {
  event.stopPropagation();
}

/** Starts watching a pointer pressed on a header; it becomes a drag once it moves far enough. */
export function pressPaneHandle(event: PointerEvent, handlers: PaneDragHandlers) {
  if (session || !event.isPrimary || event.button !== 0) return;
  const target = event.target as Element;
  const document = target.ownerDocument;
  const window = document.defaultView ?? globalThis.window;
  const initial = { x: event.clientX, y: event.clientY };
  let last = initial;
  let activated = false;

  const removeSelection = () => document.getSelection()?.removeAllRanges();
  const activate = () => {
    activated = true;
    document.addEventListener("click", stopPropagation, { capture: true });
    removeSelection();
    document.addEventListener("selectionchange", removeSelection);
    handlers.start(initial);
  };
  const move = (moveEvent: PointerEvent) => {
    const point = { x: moveEvent.clientX, y: moveEvent.clientY };
    if (!activated) {
      if (Math.hypot(point.x - initial.x, point.y - initial.y) > PANE_DRAG_DISTANCE) activate();
      return;
    }
    if (moveEvent.cancelable) moveEvent.preventDefault();
    last = point;
    handlers.move(point);
  };
  const end = () => {
    detach();
    if (activated) handlers.end(last);
  };
  const cancel = () => {
    detach();
    if (activated) handlers.cancel();
  };
  const keydown = (keyEvent: KeyboardEvent) => {
    if (keyEvent.code === "Escape") cancel();
  };
  const detach = () => {
    session = null;
    document.removeEventListener("pointermove", move);
    document.removeEventListener("pointerup", end);
    document.removeEventListener("pointercancel", cancel);
    window.removeEventListener("resize", cancel);
    window.removeEventListener("dragstart", preventDefault);
    window.removeEventListener("visibilitychange", cancel);
    window.removeEventListener("contextmenu", preventDefault);
    // The release's click and selection come after the pointer is up.
    setTimeout(() => {
      document.removeEventListener("keydown", keydown);
      document.removeEventListener("click", stopPropagation, { capture: true });
      document.removeEventListener("selectionchange", removeSelection);
    }, 50);
  };
  document.addEventListener("pointermove", move, { passive: false });
  document.addEventListener("pointerup", end);
  document.addEventListener("pointercancel", cancel);
  window.addEventListener("resize", cancel);
  window.addEventListener("dragstart", preventDefault);
  window.addEventListener("visibilitychange", cancel);
  window.addEventListener("contextmenu", preventDefault);
  document.addEventListener("keydown", keydown);
  session = { handlers, stop: cancel };
}

/** Picks the Pane up from the keyboard when Space or Enter is pressed on its header itself. */
export function keyPaneHandle(event: KeyboardEvent, handlers: PaneDragHandlers) {
  if (session || !KEYBOARD_START.includes(event.code)) return;
  const handle = event.currentTarget as HTMLElement;
  if (event.target !== handle) return;
  event.preventDefault();
  const document = handle.ownerDocument;
  const window = document.defaultView ?? globalThis.window;
  const keydown = (keyEvent: KeyboardEvent) => {
    if (KEYBOARD_END.includes(keyEvent.code)) {
      keyEvent.preventDefault();
      detach();
      handlers.end(null);
      restoreFocus();
      return;
    }
    if (keyEvent.code === "Escape") {
      keyEvent.preventDefault();
      cancel();
      return;
    }
    if (ARROWS.includes(keyEvent.code) && handlers.key(keyEvent.code)) keyEvent.preventDefault();
  };
  const cancel = () => {
    detach();
    handlers.cancel();
    restoreFocus();
  };
  const restoreFocus = () => {
    window.requestAnimationFrame(() => {
      if (handle.isConnected && document.activeElement !== handle) handle.focus();
    });
  };
  let attached = false;
  const detach = () => {
    session = null;
    window.removeEventListener("resize", cancel);
    window.removeEventListener("visibilitychange", cancel);
    if (attached) document.removeEventListener("keydown", keydown);
    attached = false;
  };
  window.addEventListener("resize", cancel);
  window.addEventListener("visibilitychange", cancel);
  // The key that picked the Pane up must not also drop it.
  setTimeout(() => {
    if (session !== current) return;
    attached = true;
    document.addEventListener("keydown", keydown);
  });
  const current: Session = { handlers, stop: cancel };
  session = current;
  scrollIntoViewIfNeeded(handle.closest<HTMLElement>("[data-pane-id]") ?? handle);
  handlers.start(null);
}

function scrollIntoViewIfNeeded(element: HTMLElement) {
  const rect = element.getBoundingClientRect();
  if (rect.top < 0 || rect.left < 0 || rect.bottom > innerHeight || rect.right > innerWidth)
    element.scrollIntoView?.({ block: "center", inline: "center" });
}
