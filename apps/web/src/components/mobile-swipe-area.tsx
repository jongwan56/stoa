/**
 * The compact work page, which a sideways swipe from anywhere on it pulls a side drawer open
 * across: rightwards the workspace drawer at the leading edge, leftwards the Assistant at the trailing
 * one. One rule decides for both, on the first move the browser reports, which already lies past
 * its touch slop: a move at least as sideways as it is up or down is a pull, anything else stays
 * the page's.
 * Deciding then, before the browser can start scrolling, keeps a slightly curved thumb swipe from
 * being lost to a scroll that cancels it.
 */
import { type Child, type MaybeAccessor, onCleanup, read } from "@stoa/view";
import type { JSX } from "@stoa/view/jsx-runtime";
import { text } from "@/i18n/text";
import type { DrawerPull } from "@/ui/drawer";

/** A finger held this long before moving is a long press, which selects text. */
const LONG_PRESS_MS = 400;
/** What keeps its own sideways drags: fields, sliders and resize handles, open layers, a Terminal
 * whose program reads the mouse, and anything marked to keep them. */
const KEEPS_DRAGS =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="slider"], [role="separator"], [role="dialog"], [role="menu"], .xterm.enable-mouse-events, [data-drawer-swipe="ignore"]';

/** Whether a drag starting on `target` belongs to it rather than to the page. */
function keepsDrag(target: EventTarget | null, area: HTMLElement) {
  if (!(target instanceof Element) || !area.contains(target)) return true;
  if (target.closest(KEEPS_DRAGS)) return true;
  // Content that scrolls sideways, such as code blocks and tables, keeps the gesture even at its
  // edge, so a swipe across it never does two different things.
  for (let node: Element | null = target; node && node !== area; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (/(auto|scroll)/.test(style.overflowX) && node.scrollWidth > node.clientWidth) return true;
  }
  return false;
}

/** Whether text is selected under `x`, `y`: a swipe starting there stays with the selection. */
function selectedAt(x: number, y: number) {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return false;
  for (let index = 0; index < selection.rangeCount; index++)
    for (const rect of selection.getRangeAt(index).getClientRects())
      if (rect.left <= x && x <= rect.right && rect.top <= y && y <= rect.bottom) return true;
  return false;
}

export function MobileSwipeArea(
  props: Omit<JSX.IntrinsicElements["section"], "class"> & {
    class?: MaybeAccessor<string | undefined>;
    disabled: MaybeAccessor<boolean>;
    /** The drawer a rightward swipe opens, and the one a leftward swipe opens, when there is one. */
    leading: () => DrawerPull | null;
    trailing: () => DrawerPull | null;
  },
): Child {
  const { disabled, leading, trailing, class: className, ref, children, ...rest } = props;
  /** The touch being followed: `pull` once it pulls a drawer, `null` once it is the page's. */
  let gesture: {
    x: number;
    y: number;
    at: number;
    pull?: { drawer: DrawerPull; sign: 1 | -1 } | null;
  } | null = null;

  const bind = (area: HTMLElement) => {
    const start = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (event.touches.length !== 1 || !touch) {
        // A second finger takes the gesture away from the drawer.
        if (gesture?.pull) gesture.pull.drawer.cancel(event);
        gesture = null;
        return;
      }
      const { clientX: x, clientY: y } = touch;
      const page = read(disabled) || keepsDrag(event.target, area) || selectedAt(x, y);
      gesture = { x, y, at: event.timeStamp, ...(page ? { pull: null } : {}) };
    };
    const move = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (!gesture || gesture.pull === null || !touch) return;
      const dx = touch.clientX - gesture.x;
      if (gesture.pull === undefined) {
        const dy = touch.clientY - gesture.y;
        if (dx === 0 && dy === 0) return;
        // A move as sideways as it is up or down goes to the drawer: a thumb swipe often starts
        // on a curve, while a scroll runs close to straight up or down.
        const drawer = Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? leading() : trailing()) : null;
        if (!drawer || event.timeStamp - gesture.at >= LONG_PRESS_MS || !event.cancelable) {
          gesture.pull = null;
          return;
        }
        if (!drawer.begin(event, gesture.at)) {
          gesture.pull = null;
          return;
        }
        gesture.pull = { drawer, sign: dx > 0 ? 1 : -1 };
      }
      // The pull holds the finger, so the page neither scrolls nor takes it as a press.
      if (event.cancelable) event.preventDefault();
      gesture.pull.drawer.follow(event, gesture.pull.sign * dx);
    };
    const end = (event: TouchEvent) => {
      if (gesture?.pull) gesture.pull.drawer.finish(event);
      gesture = null;
    };
    const cancel = (event: TouchEvent) => {
      if (gesture?.pull) gesture.pull.drawer.cancel(event);
      gesture = null;
    };
    area.addEventListener("touchstart", start, { passive: true });
    area.addEventListener("touchmove", move, { passive: false });
    area.addEventListener("touchend", end);
    area.addEventListener("touchcancel", cancel);
    onCleanup(() => {
      area.removeEventListener("touchstart", start);
      area.removeEventListener("touchmove", move);
      area.removeEventListener("touchend", end);
      area.removeEventListener("touchcancel", cancel);
    });
    ref?.(area as HTMLElement & HTMLDivElement);
  };

  return (
    <section
      {...rest}
      ref={bind}
      class={() => read(className)}
      // The page itself, not an invisible overlay: it stays usable however a swipe goes. Named, a
      // section is a region landmark.
      aria-label={text("shell.sidebar.workspaces")}
    >
      {children}
    </section>
  );
}
