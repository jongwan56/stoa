// @vitest-environment jsdom
import { mount, signal } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { terminalKeyHaptic } from "../native-bridge";
import { encodeTerminalKey, type TerminalKeyOperation } from "../terminal-keyboard";
import { TerminalKeyboard } from "./terminal-keyboard";

vi.mock("../native-bridge", () => ({ terminalKeyHaptic: vi.fn() }));

let container: HTMLDivElement;
let unmount: (() => void) | undefined;
const open = signal(true);
const disabled = signal(false);
const inputs: string[] = [];
function send(operation: TerminalKeyOperation) {
  inputs.push(encodeTerminalKey(operation));
}
function button(label: string) {
  const result = Array.from(container.querySelectorAll("button")).find(
    (element) => element.getAttribute("aria-label") === label,
  );
  if (!result) throw new Error(`Missing key: ${label}`);
  return result;
}
/** Runs `fn`; the view updates synchronously. */
async function act(fn: () => unknown) {
  await fn();
}
async function click(label: string) {
  await act(async () => button(label).click());
}
async function render(isOpen = true, isDisabled = false) {
  open.set(isOpen);
  disabled.set(isDisabled);
  unmount ??= mount(
    <TerminalKeyboard open={open} disabled={disabled} onOpenChange={() => {}} onKey={send} />,
    container,
  );
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("PointerEvent", MouseEvent);
  Object.defineProperty(HTMLElement.prototype, "setPointerCapture", {
    configurable: true,
    value: vi.fn(),
  });
  inputs.length = 0;
  container = document.createElement("div");
  document.body.append(container);
});
afterEach(async () => {
  unmount?.();
  unmount = undefined;
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(HTMLElement.prototype, "setPointerCapture");
});

test("one-shot modifiers, combined controls and caps retain real keyboard semantics", async () => {
  await render();
  await click("Shift");
  await click("Q");
  await click("q");
  await click("Ctrl");
  await click("Alt");
  await click("c");
  await click("c");
  await click("Shift");
  await click("Tab");
  await click("Shift");
  await click("Shift");
  await click("Q");
  await click("W");
  await click("ArrowUp");
  expect(inputs).toEqual(["Q", "q", "\x1b\x03", "c", "\x1b[Z", "Q", "W", "\x1b[A"]);
  await click("숫자 및 기호 배열");
  await click("1");
  await click("추가 기호 배열");
  await click("[");
  await click("추가 터미널 키");
  await click("F12");
  await click("Enter");
  expect(inputs.slice(-4)).toEqual(["1", "[", "\x1b[24~", "\r"]);
  await click("영문 배열");
  await click("q");
  expect(inputs.at(-1)).toBe("q");
});

test("mobile layouts keep editing keys stable and expose every printable ASCII character", async () => {
  await render();
  const rows = () => Array.from(container.querySelectorAll(".terminal-keyboard-row"));
  expect(rows()[1]?.textContent).toBe("qwertyuiop");
  expect(rows()[2]?.textContent).toBe("asdfghjkl");
  expect(rows()[3]?.lastElementChild?.getAttribute("aria-label")).toBe("Backspace");
  expect(rows()[4]?.lastElementChild?.getAttribute("aria-label")).toBe("Enter");
  const available = new Set<string>();
  function collect() {
    for (const element of container.querySelectorAll("button")) {
      const label = element.getAttribute("aria-label");
      if (label?.length === 1) available.add(label);
    }
  }
  collect();
  await click("Shift");
  collect();
  await click("숫자 및 기호 배열");
  collect();
  await click("1");
  await click("2");
  await click("Backspace");
  await click("추가 기호 배열");
  collect();
  await click("|");
  await click("Backspace");
  await click("숫자 배열");
  await click("3");
  await click("영문 배열");
  await click("Space");
  await click("Enter");
  expect(inputs).toEqual(["1", "2", "\x7f", "|", "\x7f", "3", " ", "\r"]);
  for (let code = 33; code <= 126; code++)
    expect(available.has(String.fromCharCode(code))).toBe(true);
});

test("touch repeat sends once immediately, stops on cancellation, and never adds a click duplicate", async () => {
  await render();
  vi.useFakeTimers();
  const key = button("Backspace");
  await act(async () =>
    key.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 })),
  );
  expect(inputs).toEqual(["\x7f"]);
  await act(async () => vi.advanceTimersByTime(530));
  expect(inputs).toHaveLength(4);
  expect(terminalKeyHaptic).toHaveBeenCalledTimes(1);
  await act(async () => key.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true })));
  await act(async () => vi.advanceTimersByTime(1000));
  await act(async () => key.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })));
  expect(inputs).toHaveLength(4);
  await act(async () =>
    key.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 })),
  );
  await render(false);
  await act(async () => vi.advanceTimersByTime(1000));
  expect(inputs).toHaveLength(5);
  expect(terminalKeyHaptic).toHaveBeenCalledTimes(2);
});

test("disconnect cancels a held key, clears modifiers and prevents queued input", async () => {
  await render();
  vi.useFakeTimers();
  await click("Ctrl");
  await act(async () =>
    button("ArrowLeft").dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, button: 0 }),
    ),
  );
  await render(true, true);
  await act(async () => vi.advanceTimersByTime(1000));
  expect(inputs).toEqual(["\x1b[1;5D"]);
  await click("c");
  expect(inputs).toHaveLength(1);
  await render();
  await click("c");
  expect(inputs).toEqual(["\x1b[1;5D", "c"]);
});
