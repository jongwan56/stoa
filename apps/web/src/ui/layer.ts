/**
 * What every popup layer shares: a stack that decides which layer Escape, an outside press and the
 * platform's Back reach, focus moved in and given back, and a modal's focus trap and scroll lock.
 */
import { type BackLayer, backTargetVisible, registerNativeBack } from "@/native-back";

export type DismissReason =
  | "escape"
  | "outside"
  | "back"
  | "trigger"
  | "item"
  | "focus-out"
  | "swipe";

export interface LayerOptions {
  /** The layer's own elements: a press or focus inside any of them is inside the layer. */
  elements: () => (Element | null | undefined)[];
  /** The element that opened the layer; pressing it is left to the trigger itself. */
  trigger?: () => Element | null | undefined;
  parent?: Layer | null;
  modal?: boolean;
  /** Whether Escape closes the layer. */
  escape?: boolean;
  /** Whether a press outside closes the layer. */
  outsidePress?: boolean | ((event: Event) => boolean);
  /** Whether Back takes this layer; off for layers that never block the screen, like tooltips. */
  back?: boolean;
  dismiss: (reason: DismissReason, event: Event) => void;
}

export class Layer implements BackLayer {
  parent: Layer | null;
  /** Set while the platform's Back closes the layer, so focus does not return to an editor. */
  closedByBack = false;
  private releaseBack: (() => void) | undefined;
  constructor(readonly options: LayerOptions) {
    this.parent = options.parent ?? null;
  }

  /** Whether `target` is inside this layer or a layer opened from it. */
  contains(target: Node | null): boolean {
    if (!target) return false;
    for (const layer of stack) {
      if (layer !== this && !layer.descendsFrom(this)) continue;
      for (const element of layer.options.elements()) if (element?.contains(target)) return true;
    }
    return false;
  }

  descendsFrom(ancestor: Layer): boolean {
    for (let parent = this.parent; parent; parent = parent.parent)
      if (parent === ancestor) return true;
    return false;
  }

  open(): void {
    if (stack.includes(this)) return;
    // A popup opened from inside another layer by a separate mount (its own `mount` call) has
    // no view parent: it belongs to the layer its trigger is in, as a nested popup does.
    if (!this.options.parent) {
      const trigger = this.options.trigger?.();
      this.parent = trigger ? (topmost((layer) => layer.contains(trigger)) ?? null) : null;
    }
    stack.push(this);
    this.closedByBack = false;
    if (stack.length === 1) install();
    if (this.options.modal) lockScroll();
    if (this.options.back !== false)
      this.releaseBack = registerNativeBack({
        layer: this,
        priority: 20,
        available: () =>
          this.options
            .elements()
            .some((element) => backTargetVisible(element as HTMLElement | null)),
        dismiss: (event) => {
          this.closedByBack = true;
          this.options.dismiss("back", event);
        },
      });
  }

  close(): void {
    const index = stack.indexOf(this);
    if (index === -1) return;
    stack.splice(index, 1);
    if (this.options.modal) unlockScroll();
    this.releaseBack?.();
    this.releaseBack = undefined;
    if (stack.length === 0) uninstall();
  }
}

const stack: Layer[] = [];
const floatingRegions = new Set<Element>();

/** Registers a non-modal floating region (such as app toasts) that stays interactive above open
 * modals without dismissing them or losing keyboard focus to their trap. */
export function registerFloatingRegion(element: Element): () => void {
  floatingRegions.add(element);
  return () => {
    floatingRegions.delete(element);
  };
}

function inFloatingRegion(target: Node | null): boolean {
  if (!target) return false;
  for (const region of floatingRegions) if (region.contains(target)) return true;
  return false;
}

function topmost(filter: (layer: Layer) => boolean): Layer | undefined {
  for (let i = stack.length - 1; i >= 0; i--) {
    const layer = stack[i] as Layer;
    if (filter(layer)) return layer;
  }
  return undefined;
}

function onKeyDown(event: KeyboardEvent): void {
  if (event.key === "Escape" && !event.isComposing) {
    const layer = topmost((candidate) => candidate.options.escape !== false);
    if (!layer || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    layer.options.dismiss("escape", event);
    return;
  }
  if (event.key === "Tab") trapTab(event);
}

/**
 * A touch that began outside the layers: a tap dismisses on the mouse press the browser makes of it
 * after the touch ends, as Base UI's do, so that press lands on the backdrop rather than on what
 * lies under the closed layer. A touch that moves off its point dismisses at once.
 */
let outsideTouch: { x: number; y: number; at: number } | null = null;
const TOUCH_SLOP = 10;
const TAP_WINDOW_MS = 1000;

function onPointerDown(event: PointerEvent): void {
  if (inFloatingRegion(event.target as Node | null)) {
    outsideTouch = null;
    return;
  }
  if (event.pointerType === "touch") {
    outsideTouch = { x: event.clientX, y: event.clientY, at: event.timeStamp };
    return;
  }
  outsideTouch = null;
  dismissOutside(event);
}

function onTouchMove(event: TouchEvent): void {
  const touch = event.touches[0];
  if (!outsideTouch || !touch) return;
  if (Math.hypot(touch.clientX - outsideTouch.x, touch.clientY - outsideTouch.y) <= TOUCH_SLOP)
    return;
  outsideTouch = null;
  dismissOutside(event);
}

function onMouseDown(event: MouseEvent): void {
  const touch = outsideTouch;
  outsideTouch = null;
  if (touch && event.timeStamp - touch.at <= TAP_WINDOW_MS) dismissOutside(event);
}

function dismissOutside(event: Event): void {
  const target = event.target as Node | null;
  if (inFloatingRegion(target)) return;
  // Close every layer the press is outside of, from the top, stopping at one it is inside.
  for (let i = stack.length - 1; i >= 0; i--) {
    const layer = stack[i] as Layer;
    if (layer.contains(target)) return;
    const trigger = layer.options.trigger?.();
    if (trigger?.contains(target)) return;
    const outside = layer.options.outsidePress ?? true;
    if (outside === false || (typeof outside === "function" && !outside(event))) {
      if (layer.options.modal) return;
      continue;
    }
    layer.options.dismiss("outside", event);
    if (layer.options.modal) return;
  }
}

function onFocusIn(event: FocusEvent): void {
  const modal = topmost((layer) => Boolean(layer.options.modal));
  const target = event.target as Node | null;
  if (!modal || modal.contains(target) || inFloatingRegion(target)) return;
  // A layer above the modal, like a tooltip or a nested menu, may hold focus.
  if (
    stack.indexOf(modal) < stack.length - 1 &&
    stack.some((layer) => layer.descendsFrom(modal) && layer.contains(target))
  )
    return;
  // After a touch the layer itself takes focus back, so no field brings up the keyboard.
  const first = lastInput === "touch" ? undefined : tabbables(modal)[0];
  (first ?? (modal.options.elements()[0] as HTMLElement | undefined))?.focus({
    preventScroll: true,
  });
}

function trapTab(event: KeyboardEvent): void {
  const modal = topmost((layer) => Boolean(layer.options.modal));
  if (!modal) return;
  const elements = tabbables(modal);
  if (elements.length === 0) {
    event.preventDefault();
    return;
  }
  const first = elements[0] as HTMLElement;
  const last = elements[elements.length - 1] as HTMLElement;
  const active = document.activeElement;
  if (event.shiftKey && (active === first || !modal.contains(active))) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (active === last || !modal.contains(active))) {
    event.preventDefault();
    first.focus();
  }
}

const tabbableSelector = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type=hidden])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "iframe",
  "[contenteditable]:not([contenteditable=false])",
  "[tabindex]",
].join(",");

/** The elements Tab reaches inside a layer, in document order. */
export function tabbables(layer: Layer | Element): HTMLElement[] {
  const roots = layer instanceof Layer ? layer.options.elements() : [layer];
  const found: HTMLElement[] = [];
  for (const root of roots) {
    if (!root) continue;
    for (const element of root.querySelectorAll<HTMLElement>(tabbableSelector)) {
      if (element.tabIndex < 0 || element.closest("[inert]")) continue;
      if (element.getClientRects().length === 0 && !import.meta.env.VITEST) continue;
      found.push(element);
    }
  }
  return found;
}

function install(): void {
  document.addEventListener("keydown", onKeyDown, true);
  document.addEventListener("pointerdown", onPointerDown, true);
  document.addEventListener("touchmove", onTouchMove, true);
  document.addEventListener("mousedown", onMouseDown, true);
  document.addEventListener("focusin", onFocusIn, true);
}

function uninstall(): void {
  document.removeEventListener("keydown", onKeyDown, true);
  document.removeEventListener("pointerdown", onPointerDown, true);
  document.removeEventListener("touchmove", onTouchMove, true);
  document.removeEventListener("mousedown", onMouseDown, true);
  outsideTouch = null;
  document.removeEventListener("focusin", onFocusIn, true);
}

let scrollLocks = 0;
let previousOverflow = "";

function lockScroll(): void {
  if (scrollLocks++ > 0) return;
  previousOverflow = document.documentElement.style.overflow;
  document.documentElement.style.overflow = "hidden";
}

function unlockScroll(): void {
  if (--scrollLocks > 0) return;
  document.documentElement.style.overflow = previousOverflow;
}

/** How the layer was opened, which decides where focus starts. */
export type OpenMethod = "keyboard" | "mouse" | "touch" | "pen";

let lastInput: OpenMethod = "mouse";
if (typeof document !== "undefined") {
  document.addEventListener(
    "pointerdown",
    (event) => {
      lastInput =
        event.pointerType === "touch" || event.pointerType === "pen" ? event.pointerType : "mouse";
    },
    true,
  );
  document.addEventListener(
    "keydown",
    (event) => {
      if (!event.metaKey && !event.ctrlKey && !event.altKey) lastInput = "keyboard";
    },
    true,
  );
}

/**
 * The kind of input that acted last, for deciding how a layer that just opened takes focus. A
 * click no press made (`detail` 0) came from a keyboard or assistive technology, as Base UI
 * counts it.
 */
export function lastInputMethod(event?: Event): OpenMethod {
  if (event instanceof MouseEvent && event.type === "click" && event.detail === 0)
    return "keyboard";
  return lastInput;
}

/** Moves focus to `target` once the layer's DOM is in place. */
export function focusSoon(target: () => HTMLElement | null | undefined): void {
  requestAnimationFrame(() => target()?.focus({ preventScroll: true }));
}
