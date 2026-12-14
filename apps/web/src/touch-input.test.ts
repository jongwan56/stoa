// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test } from "vitest";
import { installHardwareKeyboardState, usingHardwareKeyboard } from "./touch-input";

let uninstall = () => {};
beforeEach(() => {
  uninstall = installHardwareKeyboardState();
});
afterEach(() => uninstall());

const key = (code: string) =>
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code, bubbles: true }));
const pointer = (pointerType: string) =>
  document.dispatchEvent(new PointerEvent("pointerdown", { pointerType, bubbles: true }));

test("a hardware key is typing until the next touch or pen contact", () => {
  expect(usingHardwareKeyboard()).toBe(false);
  key("Enter");
  expect(usingHardwareKeyboard()).toBe(true);
  pointer("mouse");
  expect(usingHardwareKeyboard()).toBe(true);
  pointer("touch");
  expect(usingHardwareKeyboard()).toBe(false);
  key("KeyA");
  pointer("pen");
  expect(usingHardwareKeyboard()).toBe(false);
});

test("an on-screen keyboard reports no physical key", () => {
  key("");
  expect(usingHardwareKeyboard()).toBe(false);
});
