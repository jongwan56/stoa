// @vitest-environment jsdom
import { expect, test } from "vitest";
import { controlTerminalKeyboard, encodeTerminalKey, terminalKeyLabel } from "./terminal-keyboard";

test("encodes shell controls without browser keyboard shortcuts", () => {
  for (const [key, expected] of [
    ["c", "\x03"],
    ["d", "\x04"],
    ["z", "\x1a"],
    ["l", "\x0c"],
    ["r", "\x12"],
    ["a", "\x01"],
    ["e", "\x05"],
    ["[", "\x1b"],
    [" ", "\0"],
  ] as const) {
    expect(encodeTerminalKey({ key, ctrl: true })).toBe(expected);
  }
  expect(encodeTerminalKey({ key: "b", alt: true })).toBe("\x1bb");
  expect(encodeTerminalKey({ key: "c", alt: true, ctrl: true })).toBe("\x1b\x03");
  expect(encodeTerminalKey({ key: "Tab", shift: true })).toBe("\x1b[Z");
  expect(encodeTerminalKey({ key: "Enter" })).toBe("\r");
  expect(encodeTerminalKey({ key: "Backspace" })).toBe("\x7f");
  expect(encodeTerminalKey({ key: "Backspace", ctrl: true })).toBe("\b");
});

test("uses application cursor mode and VT modifier parameters for navigation and function keys", () => {
  expect(encodeTerminalKey({ key: "ArrowUp" })).toBe("\x1b[A");
  expect(encodeTerminalKey({ key: "ArrowUp" }, true)).toBe("\x1bOA");
  expect(encodeTerminalKey({ key: "ArrowLeft", ctrl: true }, true)).toBe("\x1b[1;5D");
  expect(encodeTerminalKey({ key: "ArrowRight", ctrl: true, shift: true, alt: true })).toBe(
    "\x1b[1;8C",
  );
  expect(encodeTerminalKey({ key: "Home" }, true)).toBe("\x1bOH");
  expect(encodeTerminalKey({ key: "Delete" })).toBe("\x1b[3~");
  expect(encodeTerminalKey({ key: "PageDown", ctrl: true })).toBe("\x1b[6;5~");
  expect(encodeTerminalKey({ key: "F1" })).toBe("\x1bOP");
  expect(encodeTerminalKey({ key: "F4", shift: true })).toBe("\x1b[1;2S");
  expect(encodeTerminalKey({ key: "F12" })).toBe("\x1b[24~");
});

test("shifted legends match emitted US keyboard characters", () => {
  const plain = Array.from("1234567890-=[]\\;',./`");
  const shifted = Array.from('!@#$%^&*()_+{}|:"<>?~');
  plain.forEach((key, index) => {
    expect(terminalKeyLabel(key, true)).toBe(shifted[index]);
    expect(encodeTerminalKey({ key, shift: true })).toBe(shifted[index]);
  });
  expect(encodeTerminalKey({ key: "q", shift: true })).toBe("Q");
  expect(encodeTerminalKey({ key: "c", shift: true, ctrl: true })).toBe("\x03");
});

test("virtual input stays non-editable on refocus and restores original native/IME attributes", () => {
  const textarea = document.createElement("textarea");
  document.body.append(textarea);
  textarea.inputMode = "text";
  const control = controlTerminalKeyboard(textarea);
  textarea.focus();
  control(true);
  expect(document.activeElement).not.toBe(textarea);
  expect(textarea.readOnly).toBe(true);
  expect(textarea.inputMode).toBe("none");
  textarea.focus();
  expect(textarea.readOnly).toBe(true);
  control(false);
  expect(textarea.readOnly).toBe(false);
  expect(textarea.inputMode).toBe("text");
  textarea.remove();
  const other = document.createElement("textarea");
  const restore = controlTerminalKeyboard(other);
  restore(true);
  restore(false);
  expect(other.hasAttribute("inputmode")).toBe(false);
});
