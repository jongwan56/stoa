import { type Accessor, effect, onCleanup } from "@stoa/view";

export interface BackLayer {
  parent: BackLayer | null;
}
interface BackHandler {
  layer?: BackLayer;
  priority: number;
  available: () => boolean;
  dismiss: (event: Event) => void;
  forward?: () => void;
}
const handlers = new Set<BackHandler>();
const presence = new Set<(present: boolean) => void>();

/** Whether anything in the app currently takes Back: an open layer, Settings or history. */
export function hasNativeBack() {
  return handlers.size > 0;
}

/** Calls `listener` whenever the app starts or stops taking Back. */
export function subscribeNativeBack(listener: (present: boolean) => void) {
  presence.add(listener);
  return () => {
    presence.delete(listener);
  };
}

function descendant(layer: BackLayer | undefined, ancestor: BackLayer | undefined): boolean {
  if (!ancestor) return false;
  for (let parent = layer?.parent; parent; parent = parent.parent) {
    if (parent === ancestor) return true;
  }
  return false;
}

function topHandler() {
  let top: BackHandler | undefined;
  for (const candidate of handlers) {
    if (!candidate.available()) continue;
    if (
      !top ||
      candidate.priority > top.priority ||
      (candidate.priority === top.priority && !descendant(top.layer, candidate.layer))
    )
      top = candidate;
  }
  return top;
}

function handleBack(event: Event) {
  if (event.defaultPrevented) return;
  const top = topHandler();
  if (!top) return;
  // Consume even when the owner refuses dismissal (for example while saving).
  event.preventDefault();
  event.stopImmediatePropagation();
  top.dismiss(event);
}

export function registerNativeBack(handler: BackHandler) {
  if (!handlers.size) {
    window.addEventListener("stoa-native-back", handleBack, true);
    for (const listener of presence) listener(true);
  }
  handlers.add(handler);
  return () => {
    handlers.delete(handler);
    if (!handlers.size) {
      window.removeEventListener("stoa-native-back", handleBack, true);
      for (const listener of presence) listener(false);
    }
  };
}

/** Only visible surfaces participate. */
export function backTargetVisible(element: HTMLElement | null) {
  if (!element?.isConnected || element.closest('[inert], [hidden], [aria-hidden="true"]'))
    return false;
  for (let current: HTMLElement | null = element; current; current = current.parentElement) {
    const style = window.getComputedStyle(current);
    if (style.display === "none" || style.visibility === "hidden") return false;
  }
  return true;
}

/** Takes Back while `enabled` holds, in the current scope. */
export function nativeBack({
  enabled,
  priority = 10,
  layer,
  available = () => true,
  dismiss,
  forward,
}: Omit<BackHandler, "priority"> & { priority?: number; enabled: Accessor<boolean> }) {
  effect(() => {
    if (!enabled()) return;
    onCleanup(registerNativeBack({ priority, layer, available, dismiss, forward }));
  });
}

/** Routes side-button presses through the Desktop window's app history. */
export function desktopMouseNavigation(forward: () => void) {
  const events = ["pointerdown", "pointerup", "mousedown", "mouseup", "auxclick"] as const;
  const mouse = (event: MouseEvent) => {
    const platform = document.documentElement.dataset.nativePlatform;
    if (
      (platform !== "macos" && platform !== "windows") ||
      (event.button !== 3 && event.button !== 4)
    )
      return;
    // Pointer down can dismiss an outside layer before the click. An uncanceled mouseup can
    // navigate WebView history. Consume both even when app history has reached an end.
    event.preventDefault();
    event.stopImmediatePropagation();
    // WebView2 sends auxclick even over disabled controls that suppress mouseup. Wry on macOS
    // synthesizes only mousedown and mouseup for these buttons.
    if (event.type !== (platform === "windows" ? "auxclick" : "mouseup")) return;
    const top = topHandler();
    if (event.button === 3) top?.dismiss(event);
    else if (top) top.forward?.();
    else forward();
  };
  for (const type of events) window.addEventListener(type, mouse, true);
  onCleanup(() => {
    for (const type of events) window.removeEventListener(type, mouse, true);
  });
}
