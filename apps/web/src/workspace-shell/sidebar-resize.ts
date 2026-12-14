import { type Accessor, effect, onCleanup, signal } from "@stoa/view";
import {
  CONVERSATION_WIDTH_KEY,
  SIDEBAR_COLLAPSED_KEY,
  SIDEBAR_WIDTH_KEY,
} from "../browser-storage";

const SIDEBAR_DEFAULT_WIDTH = 260;
/** Room for the brand row's four 34px actions beside the macOS traffic lights. */
export const SIDEBAR_MIN_WIDTH = 240;
export const SIDEBAR_MAX_WIDTH = 420;

const CONVERSATION_DEFAULT_WIDTH = 380;
/** Room for a sent bubble beside the answer column and the field with its send disc. */
export const CONVERSATION_MIN_WIDTH = 320;
export const CONVERSATION_MAX_WIDTH = 720;

function storeShellPreference(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Storage can be unavailable in hardened or embedded browsing contexts.
  }
}

/** A docked column's width: dragged, stepped with the keyboard or reset, and kept in
 * localStorage for this screen. `edge` is the side of the window the column docks to, so a
 * right-docked column grows as its handle moves left. */
function widthResize(options: {
  key: string;
  initial: number;
  min: number;
  max: number;
  edge: "left" | "right";
}) {
  const clamp = (value: number) => Math.min(options.max, Math.max(options.min, Math.round(value)));
  const stored = () => {
    try {
      const value = Number(window.localStorage.getItem(options.key));
      return Number.isFinite(value) && value > 0 ? clamp(value) : options.initial;
    } catch {
      return options.initial;
    }
  };
  const grows = options.edge === "left" ? 1 : -1;
  const width = signal(stored());
  const resizing = signal(false);
  let origin: { pointerId: number; pointerX: number; width: number } | null = null;

  const move = (event: PointerEvent) => {
    if (!origin || event.pointerId !== origin.pointerId) return;
    event.preventDefault();
    width.set(clamp(origin.width + grows * (event.clientX - origin.pointerX)));
  };
  const finish = (event: PointerEvent) => {
    if (!origin || event.pointerId !== origin.pointerId) return;
    origin = null;
    resizing.set(false);
    storeShellPreference(options.key, String(width.peek()));
  };
  effect(() => {
    if (!resizing()) return;
    window.addEventListener("pointermove", move, { passive: false });
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    onCleanup(() => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
    });
  });

  function update(next: number) {
    const value = clamp(next);
    width.set(value);
    storeShellPreference(options.key, String(value));
  }

  function start(event: PointerEvent) {
    event.preventDefault();
    origin = { pointerId: event.pointerId, pointerX: event.clientX, width: width.peek() };
    resizing.set(true);
  }

  /** Arrow keys move the handle the way they point; Home and End take the narrowest and widest. */
  function keyboard(event: KeyboardEvent) {
    const direction = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
    if (!direction && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    if (event.key === "Home") return update(options.min);
    if (event.key === "End") return update(options.max);
    update(width.peek() + grows * direction * (event.shiftKey ? 32 : 16));
  }

  return {
    width: width as Accessor<number>,
    resizing: resizing as Accessor<boolean>,
    start,
    keyboard,
    reset: () => update(options.initial),
  };
}

/** Whether the rail stays hidden on this screen; read by `public/theme-boot.js` too. */
export function storedSidebarCollapsed() {
  try {
    return window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "true";
  } catch {
    return false;
  }
}

/** The rail width and whether the rail is hidden, both kept per screen. */
export function sidebarResize() {
  const rail = widthResize({
    key: SIDEBAR_WIDTH_KEY,
    initial: SIDEBAR_DEFAULT_WIDTH,
    min: SIDEBAR_MIN_WIDTH,
    max: SIDEBAR_MAX_WIDTH,
    edge: "left",
  });
  const sidebarCollapsed = signal(storedSidebarCollapsed());

  function setSidebarCollapsed(collapsed: boolean) {
    sidebarCollapsed.set(collapsed);
    storeShellPreference(SIDEBAR_COLLAPSED_KEY, String(collapsed));
  }

  return {
    sidebarWidth: rail.width,
    sidebarResizing: rail.resizing,
    sidebarCollapsed: sidebarCollapsed as Accessor<boolean>,
    setSidebarCollapsed,
    startSidebarResize: rail.start,
    resizeSidebarWithKeyboard: rail.keyboard,
    resetSidebarWidth: rail.reset,
  };
}

/** The docked conversation panel's width, kept per screen like the rail's. */
export function conversationResize() {
  return widthResize({
    key: CONVERSATION_WIDTH_KEY,
    initial: CONVERSATION_DEFAULT_WIDTH,
    min: CONVERSATION_MIN_WIDTH,
    max: CONVERSATION_MAX_WIDTH,
    edge: "right",
  });
}
