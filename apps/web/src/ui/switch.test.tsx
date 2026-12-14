// @vitest-environment jsdom
import { mount, signal } from "@stoa/view";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("@/native-bridge", () => ({ nativeHaptic: vi.fn() }));

import { nativeHaptic } from "@/native-bridge";
import { Switch } from "./switch";

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
});

function show(view: () => unknown) {
  const container = document.createElement("div");
  document.body.append(container);
  dispose = mount(view as never, container);
  return container;
}

test("a switch flips when pressed, reports the change and gives toggle feedback", () => {
  const changes: boolean[] = [];
  const container = show(() => (
    <Switch aria-label="Vim" onCheckedChange={(checked) => changes.push(checked)} />
  ));
  const control = container.querySelector('[role="switch"]') as HTMLButtonElement;
  const thumb = container.querySelector('[data-slot="switch-thumb"]') as HTMLElement;
  expect(control.getAttribute("aria-checked")).toBe("false");
  expect(control.hasAttribute("data-unchecked")).toBe(true);
  expect(control.getAttribute("aria-label")).toBe("Vim");
  control.click();
  expect(control.getAttribute("aria-checked")).toBe("true");
  expect(control.hasAttribute("data-checked")).toBe(true);
  expect(thumb.hasAttribute("data-checked")).toBe(true);
  expect(changes).toEqual([true]);
  expect(nativeHaptic).toHaveBeenCalledWith("toggle");
});

test("a controlled switch follows its state; the keyboard presses it as a button", () => {
  const checked = signal(true);
  const container = show(() => (
    <Switch checked={checked} onCheckedChange={(next) => checked.set(next)} />
  ));
  const control = container.querySelector('[role="switch"]') as HTMLButtonElement;
  expect(control.tagName).toBe("BUTTON");
  expect(control.type).toBe("button");
  expect(control.tabIndex).toBe(0);
  control.focus();
  // Space and Enter press a native button, which clicks it.
  control.click();
  expect(checked()).toBe(false);
  checked.set(true);
  expect(control.getAttribute("aria-checked")).toBe("true");
});

test("a disabled switch stays put and leaves the tab order", () => {
  const changes: boolean[] = [];
  const container = show(() => (
    <Switch disabled defaultChecked onCheckedChange={(next) => changes.push(next)} />
  ));
  const control = container.querySelector('[role="switch"]') as HTMLButtonElement;
  expect(control.getAttribute("aria-disabled")).toBe("true");
  expect(control.hasAttribute("data-disabled")).toBe(true);
  expect(control.tabIndex).toBe(-1);
  control.click();
  expect(control.getAttribute("aria-checked")).toBe("true");
  expect(changes).toEqual([]);
});
