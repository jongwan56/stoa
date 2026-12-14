import { openPaneOverlay, overlayOpen, topOverlayLayer } from "@stoa/agent-core/overlays";
import { afterEach, expect, test, vi } from "vitest";

const closes: (() => void)[] = [];
afterEach(() => {
  for (const close of closes.splice(0)) close();
});

function open(layer: number, takeKey?: (event: KeyboardEvent) => boolean) {
  const close = openPaneOverlay({ layer, takeKey });
  closes.push(close);
  return close;
}

/** A key as the Pane's own listener on the window would see it, or not. */
function press(key: string, init: KeyboardEventInit = {}) {
  const reached = vi.fn();
  window.addEventListener("keydown", reached);
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  document.body.dispatchEvent(event);
  window.removeEventListener("keydown", reached);
  return { event, reachedPane: reached.mock.calls.length > 0 };
}

test("the Pane knows while any overlay is open and which layer is on top", () => {
  expect(overlayOpen()).toBe(false);
  expect(topOverlayLayer()).toBe(0);
  const closeMenu = open(10);
  const closeSheet = open(20);
  expect(overlayOpen()).toBe(true);
  expect(topOverlayLayer()).toBe(20);
  closeSheet();
  expect(topOverlayLayer()).toBe(10);
  closeMenu();
  // Closing twice is harmless.
  closeMenu();
  expect(overlayOpen()).toBe(false);
});

test("the topmost overlay is offered each key first, and a key it takes goes no further", () => {
  const below = vi.fn(() => true);
  const above = vi.fn((event: KeyboardEvent) => event.key === "Escape");
  open(20, below);
  open(30, above);
  expect(press("Escape").reachedPane).toBe(false);
  expect(above).toHaveBeenCalledTimes(1);
  expect(below).not.toHaveBeenCalled();
  // A key the top overlay leaves goes on to the Pane, not to the overlay below.
  expect(press("a").reachedPane).toBe(true);
  expect(below).not.toHaveBeenCalled();
});

test("of overlays on one layer the one opened last is on top", () => {
  const first = vi.fn(() => true);
  const last = vi.fn(() => true);
  open(10, first);
  open(10, last);
  press("Escape");
  expect(last).toHaveBeenCalled();
  expect(first).not.toHaveBeenCalled();
});

test("an overlay without keys of its own leaves every key to the Pane", () => {
  open(10);
  expect(press("Escape").reachedPane).toBe(true);
});

test("a key that is part of an IME composition is left to the field composing it", () => {
  const take = vi.fn(() => true);
  open(10, take);
  expect(press("Enter", { isComposing: true }).reachedPane).toBe(true);
  expect(press("Process").reachedPane).toBe(true);
  expect(take).not.toHaveBeenCalled();
});
