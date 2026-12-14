import { type Accessor, effect, onCleanup, signal, untrack } from "@stoa/view";
import { text } from "./i18n/text";
import {
  browserPaneCommand,
  type NativeBrowserAction,
  type NativeBrowserBounds,
} from "./native-bridge";

const BLOCKING =
  '[role="dialog"], [role="alertdialog"], [data-pane-dragging="true"], .pane-drag-preview';
const OVERLAYS =
  '[role="menu"], [role="alert"], [data-slot="select-content"], [data-slot="combobox-content"], [data-slot="tooltip-content"], [data-slot="drawer-content"], [data-slot="app-toast"], [data-slot="mutation-error"], [data-slot="android-download-status"]';

export function nativeBrowserPane(
  paneId: string | undefined,
  enabled: Accessor<boolean>,
  active: Accessor<boolean>,
  onLocation: (url: string) => void,
  onError: (message: string | null) => void,
  onFocus?: () => void,
) {
  const anchor = signal<HTMLElement | undefined>(undefined);
  let opened = false;
  let displayed = false;
  let closed = false;
  let lastUrl: string | undefined;
  let lastError: string | undefined;
  let focused = false;
  let previousBounds: string | undefined;
  let serial = Promise.resolve<unknown>(undefined);

  function command(action: NativeBrowserAction) {
    if (!paneId) return Promise.reject(new Error(text("native.browserPane.noId")));
    const run = serial.catch(() => undefined).then(() => browserPaneCommand(paneId, action));
    serial = run;
    return run;
  }

  function visibleBounds(element: HTMLElement): NativeBrowserBounds | null {
    if (!untrack(active) || document.hidden || element.closest("[inert]")) return null;
    if ([...document.querySelectorAll(BLOCKING)].some((node) => node.getClientRects().length > 0))
      return null;
    const bounds = element.getBoundingClientRect();
    if (
      [...document.querySelectorAll(OVERLAYS)].some((overlay) => {
        const rect = overlay.getBoundingClientRect();
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          rect.left < bounds.right &&
          rect.right > bounds.left &&
          rect.top < bounds.bottom &&
          rect.bottom > bounds.top
        );
      })
    )
      return null;
    if (bounds.width <= 0 || bounds.height <= 0) return null;
    const x = Math.max(0, bounds.x);
    const y = Math.max(0, bounds.y);
    const width = Math.min(window.innerWidth, bounds.right) - x;
    const height = Math.min(window.innerHeight, bounds.bottom) - y;
    if (width <= 0 || height <= 0) return null;
    return { x, y, width, height, radii: clipRadii(element, x, y, x + width, y + height) };
  }

  let nextFrame = 0;
  let reading = false;
  let nextPoll = 0;
  let generation = 0;
  function update(time: number) {
    nextFrame = 0;
    if (closed || !opened) return;
    const element = untrack(anchor);
    const bounds = element && displayed ? visibleBounds(element) : null;
    const key = JSON.stringify(bounds);
    if (key !== previousBounds) {
      previousBounds = key;
      void command({ type: "layout", bounds }).catch((reason: unknown) => {
        if (!closed) onError(String(reason));
      });
    }
    if (bounds && time >= nextPoll && !reading) {
      reading = true;
      const observed = generation;
      nextPoll = time + 250;
      void command({ type: "status" })
        .then((state) => {
          if (closed || observed !== generation) return;
          if (Boolean(state.focused) !== focused) {
            focused = Boolean(state.focused);
            if (focused) onFocus?.();
          }
          if ((state.error ?? undefined) !== lastError) {
            lastError = state.error ?? undefined;
            onError(lastError ?? null);
          }
          if (state.failed) {
            displayed = false;
            wake();
            return;
          }
          if (!state.loading && state.url && state.url !== lastUrl) {
            lastUrl = state.url;
            onLocation(state.url);
          }
        })
        .catch((reason: unknown) => {
          if (!closed) onError(String(reason));
        })
        .finally(() => {
          reading = false;
        });
    }
    if (!document.hidden && untrack(active)) nextFrame = requestAnimationFrame(update);
    else focused = false;
  }

  function wake() {
    if (nextFrame) cancelAnimationFrame(nextFrame);
    nextFrame = 0;
    update(performance.now());
  }

  effect(() => {
    if (!enabled()) return;
    active();
    anchor();
    previousBounds = undefined;
    wake();
  });
  function acceptFocus(event: Event) {
    if ((event as CustomEvent<unknown>).detail === paneId && untrack(active)) onFocus?.();
  }
  document.addEventListener("visibilitychange", wake);
  window.addEventListener("stoa-browser-focus", acceptFocus);

  let cancelFocusWait: (() => void) | undefined;
  onCleanup(() => {
    closed = true;
    cancelFocusWait?.();
    if (nextFrame) cancelAnimationFrame(nextFrame);
    document.removeEventListener("visibilitychange", wake);
    window.removeEventListener("stoa-browser-focus", acceptFocus);
    if (opened) void command({ type: "close" }).catch(() => {});
  });

  async function display(action: NativeBrowserAction) {
    if (closed) return;
    const requested = ++generation;
    const element = document.documentElement;
    if (!opened && element.dataset.nativePlatform === "macos" && !document.hasFocus()) {
      cancelFocusWait?.();
      await new Promise<void>((resolve) => {
        const resume = () => {
          window.removeEventListener("focus", resume);
          cancelFocusWait = undefined;
          resolve();
        };
        cancelFocusWait = resume;
        window.addEventListener("focus", resume);
      });
      if (closed || requested !== generation) return;
    }
    lastUrl = undefined;
    lastError = undefined;
    displayed = false;
    wake();
    await command(action);
    if (closed) {
      void command({ type: "close" }).catch(() => {});
      return;
    }
    opened = true;
    if (requested !== generation) return;
    displayed = true;
    previousBounds = undefined;
    wake();
  }

  return {
    anchor,
    navigate: (url: string) => display({ type: "navigate", url }),
    html: (html: string) => display({ type: "html", html }),
  };
}

const clipping = new Set(["hidden", "clip", "scroll", "auto"]);

/**
 * The native view sits above the page, so the rounded overflow clip of the Pane around its anchor
 * cannot reach it. Each corner of the view takes the inner radius of the clipping ancestor whose
 * padding box shares that corner.
 */
function clipRadii(
  element: HTMLElement,
  left: number,
  top: number,
  right: number,
  bottom: number,
): NativeBrowserBounds["radii"] {
  const near = (a: number, b: number) => Math.abs(a - b) < 0.5;
  let [topLeft, topRight, bottomRight, bottomLeft] = [0, 0, 0, 0];
  for (let node = element.parentElement; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (!clipping.has(style.overflowX) && !clipping.has(style.overflowY)) continue;
    const rect = node.getBoundingClientRect();
    const borderLeft = parseFloat(style.borderLeftWidth);
    const borderTop = parseFloat(style.borderTopWidth);
    const borderRight = parseFloat(style.borderRightWidth);
    const borderBottom = parseFloat(style.borderBottomWidth);
    const atLeft = near(left, rect.left + borderLeft);
    const atTop = near(top, rect.top + borderTop);
    const atRight = near(right, rect.right - borderRight);
    const atBottom = near(bottom, rect.bottom - borderBottom);
    const inner = (current: number, shared: boolean, radius: string, ...borders: number[]) =>
      shared ? Math.max(current, parseFloat(radius) - Math.max(...borders)) : current;
    topLeft = inner(topLeft, atLeft && atTop, style.borderTopLeftRadius, borderLeft, borderTop);
    topRight = inner(
      topRight,
      atRight && atTop,
      style.borderTopRightRadius,
      borderRight,
      borderTop,
    );
    bottomRight = inner(
      bottomRight,
      atRight && atBottom,
      style.borderBottomRightRadius,
      borderRight,
      borderBottom,
    );
    bottomLeft = inner(
      bottomLeft,
      atLeft && atBottom,
      style.borderBottomLeftRadius,
      borderLeft,
      borderBottom,
    );
  }
  return [topLeft, topRight, bottomRight, bottomLeft];
}
