// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { installVirtualKeyboardState } from "./virtual-keyboard";

let height = 800;
let uninstall = () => {};
const viewport = new EventTarget() as EventTarget & { height: number };
Object.defineProperty(viewport, "height", { get: () => height });

beforeEach(() => {
  height = 800;
  vi.stubGlobal("visualViewport", viewport);
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(pointer: coarse)" }));
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  });
  Object.defineProperty(window.screen, "width", { configurable: true, value: 400 });
  Object.defineProperty(window.screen, "height", { configurable: true, value: 900 });
  document.body.innerHTML = '<textarea></textarea><button type="button">Send</button>';
  uninstall = installVirtualKeyboardState();
});
afterEach(() => {
  uninstall();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

function resize(next: number) {
  height = next;
  viewport.dispatchEvent(new Event("resize"));
}

test("marks the keyboard from a focused editor until the viewport grows back", () => {
  const editor = document.querySelector("textarea");
  const button = document.querySelector("button");
  // A viewport that shrinks without a focused editor is no keyboard.
  button?.focus();
  resize(430);
  expect(document.documentElement.dataset.keyboard).toBeUndefined();
  resize(800);
  editor?.focus();
  expect(document.documentElement.dataset.keyboard).toBeUndefined();
  resize(430);
  expect(document.documentElement.dataset.keyboard).toBe("open");
  // Tapping a control takes focus while the keyboard is still on screen, closing.
  button?.focus();
  expect(document.documentElement.dataset.keyboard).toBe("open");
  resize(800);
  expect(document.documentElement.dataset.keyboard).toBeUndefined();
  editor?.focus();
  resize(430);
  expect(document.documentElement.dataset.keyboard).toBe("open");
});

test("a foldable moving to a shorter screen measures that screen afresh", () => {
  document.querySelector("textarea")?.focus();
  // The cover screen keeps the inner screen's portrait orientation but is shorter.
  Object.defineProperty(window.screen, "width", { configurable: true, value: 360 });
  Object.defineProperty(window.screen, "height", { configurable: true, value: 760 });
  resize(660);
  expect(document.documentElement.dataset.keyboard).toBeUndefined();
  resize(380);
  expect(document.documentElement.dataset.keyboard).toBe("open");
});

test("a small viewport change such as a URL bar is not a keyboard", () => {
  document.querySelector("textarea")?.focus();
  resize(740);
  expect(document.documentElement.dataset.keyboard).toBeUndefined();
});

test("does nothing without a coarse pointer", () => {
  uninstall();
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  uninstall = installVirtualKeyboardState();
  document.querySelector("textarea")?.focus();
  resize(300);
  expect(document.documentElement.dataset.keyboard).toBeUndefined();
});
