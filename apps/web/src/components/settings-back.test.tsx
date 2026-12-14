// @vitest-environment jsdom
import { mount } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { SettingsPage } from "./settings-page";

let unmount: () => void;
let container: HTMLDivElement;
const leave = vi.fn();
const save = vi.fn();
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
beforeEach(async () => {
  vi.clearAllMocks();
  save.mockResolvedValue(undefined);
  container = document.createElement("div");
  document.body.append(container);
  unmount = mount(
    <SettingsPage
      route={{ section: "display" }}
      settings={{
        revision: 1,
        theme: "system",
        terminalTheme: "app",
        terminalFontFamily: "monospace",
        terminalFontSize: 14,
        webLinks: "pane",
      }}
      hosts={[]}
      versions={null}
      onLogout={async () => {}}
      onSave={save}
      onUpdateHost={async () => {}}
      onNavigate={leave}
      onExit={leave}
      onBack={leave}
    />,
    container,
  );
  await tick();
});
afterEach(() => {
  unmount();
  container.remove();
});
async function back() {
  const event = new CustomEvent("stoa-native-back", { cancelable: true });
  window.dispatchEvent(event);
  await tick();
  expect(event.defaultPrevented).toBe(true);
}
function font() {
  const input = container.querySelector<HTMLInputElement>('[name="terminalFontFamily"]');
  if (!input) throw new Error("Missing font input");
  return input;
}

/** Types into a field the way a keyboard does. */
async function type(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await tick();
}

test("Back leaves at once and saves a font still being typed", async () => {
  await back();
  expect(leave).toHaveBeenCalledOnce();
  expect(save).not.toHaveBeenCalled();
  leave.mockClear();
  await type(font(), "changed-font");
  await back();
  // Leaving commits the draft, as closing a settings window does; nothing asks first.
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  expect(save).toHaveBeenCalledWith(
    expect.objectContaining({ terminalFontFamily: "changed-font" }),
  );
  expect(leave).toHaveBeenCalledOnce();
});

test("Escape restores the saved font and Enter saves a typed one", async () => {
  await type(font(), "temporary");
  font().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await tick();
  expect(font().value).toBe("monospace");
  await back();
  expect(save).not.toHaveBeenCalled();
  await type(font(), "  saved-font  ");
  font().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await tick();
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ terminalFontFamily: "saved-font" }));
});
