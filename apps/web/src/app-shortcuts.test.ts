// @vitest-environment jsdom
import { openPaneOverlay } from "@stoa/agent-core/overlays";
import { afterEach, expect, test, vi } from "vitest";
import {
  APP_SHORTCUTS,
  installAppShortcuts,
  prefixKeyLabel,
  shortcutLabel,
  tabNavigation,
} from "./app-shortcuts";

const DESKTOP_SHORTCUTS = APP_SHORTCUTS.filter((item) => !("webOnly" in item));

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  document.body.replaceChildren();
  vi.useRealTimers();
});

function setup(desktop: boolean, mac: boolean) {
  const run = vi.fn();
  const pending = vi.fn();
  cleanup = installAppShortcuts({ run, pending, environment: () => ({ desktop, mac }) });
  const input = document.createElement("textarea");
  document.body.append(input);
  input.focus();
  const type = (code: string, extra: KeyboardEventInit = {}) => {
    const key =
      APP_SHORTCUTS.find((item) => item.code === code)?.key ??
      code.replace("Key", "").toLowerCase();
    const event = new KeyboardEvent("keydown", {
      code,
      key,
      bubbles: true,
      cancelable: true,
      ...extra,
    });
    input.dispatchEvent(event);
    return event;
  };
  return { run, pending, input, type, modifier: mac ? { metaKey: true } : { ctrlKey: true } };
}

test.each([true, false])(
  "desktop handles every page shortcut with mac=%s, including Korean layout keys",
  (mac) => {
    const { run, type, modifier } = setup(true, mac);
    for (const shortcut of DESKTOP_SHORTCUTS) {
      const shift = "shift" in shortcut && shortcut.shift ? { shiftKey: true } : {};
      expect(type(shortcut.code, { ...modifier, ...shift, key: "ㅜ" }).defaultPrevented).toBe(true);
      expect(run).toHaveBeenLastCalledWith(shortcut.action);
    }
    expect(run).toHaveBeenCalledTimes(DESKTOP_SHORTCUTS.length);
    // The bracket keys belong to the browser chord; Desktop uses its platform's Tab chords.
    expect(type("BracketRight", modifier).defaultPrevented).toBe(false);
  },
);

test.each([true, false])(
  "web requires the prefix with mac=%s and intercepts input before the editor",
  (mac) => {
    const { run, type, modifier, input, pending } = setup(false, mac);
    const editor = vi.fn();
    input.addEventListener("keydown", editor);
    for (const shortcut of APP_SHORTCUTS) {
      const shift = "shift" in shortcut && shortcut.shift ? { shiftKey: true } : {};
      expect(type(shortcut.code, { ...modifier, ...shift }).defaultPrevented).toBe(false);
      expect(type("KeyK", modifier).defaultPrevented).toBe(true);
      expect(pending).toHaveBeenLastCalledWith(true);
      if (shift.shiftKey) {
        // Holding Shift before T keeps the browser prefix armed.
        type("ShiftLeft", { key: "Shift", shiftKey: true });
        expect(pending).toHaveBeenLastCalledWith(true);
      }
      expect(type(shortcut.code, shift).defaultPrevented).toBe(true);
      expect(pending).toHaveBeenLastCalledWith(false);
      expect(run).toHaveBeenLastCalledWith(shortcut.action);
    }
    expect(run).toHaveBeenCalledTimes(APP_SHORTCUTS.length);
    expect(editor).toHaveBeenCalledTimes(APP_SHORTCUTS.length + 1);
  },
);

test("does not steal text, shell controls, AltGr, shifted keys, or IME composition", () => {
  const { run, type } = setup(true, true);
  for (const extra of [
    {},
    { ctrlKey: true },
    { metaKey: true, altKey: true },
    { metaKey: true, shiftKey: true },
    { metaKey: true, isComposing: true },
    { metaKey: true, keyCode: 229 },
  ]) {
    expect(type("KeyW", extra).defaultPrevented).toBe(false);
  }
  for (const code of ["KeyC", "KeyD", "KeyV", "KeyK"]) {
    expect(type(code, { ctrlKey: true }).defaultPrevented).toBe(false);
  }
  expect(run).not.toHaveBeenCalled();
});

test.each(["escape", "blur", "pointer", "timeout", "unknown", "composition"])(
  "web prefix cancels on %s",
  (reason) => {
    vi.useFakeTimers();
    const { run, type, modifier } = setup(false, false);
    type("KeyK", modifier);
    if (reason === "escape") type("Escape", { key: "Escape" });
    if (reason === "blur") window.dispatchEvent(new Event("blur"));
    if (reason === "pointer") window.dispatchEvent(new Event("pointerdown"));
    if (reason === "timeout") vi.advanceTimersByTime(3000);
    if (reason === "unknown") expect(type("KeyX").defaultPrevented).toBe(false);
    if (reason === "composition") type("KeyN", { isComposing: true });
    expect(type("KeyW").defaultPrevented).toBe(false);
    expect(run).not.toHaveBeenCalled();
  },
);

test.each([true, false])(
  "holding W never closes more than one pane or leaks repeat input, desktop=%s",
  (desktop) => {
    const { run, type, modifier } = setup(desktop, false);
    if (!desktop) type("KeyK", modifier);
    type("KeyW", desktop ? modifier : {});
    expect(type("KeyW", { ...(desktop ? modifier : {}), repeat: true }).defaultPrevented).toBe(
      true,
    );
    expect(run).toHaveBeenCalledTimes(1);
  },
);

test("dialogs and menus block destructive shortcuts and native menu actions", () => {
  const { run, type, modifier } = setup(true, true);
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  document.body.append(dialog);
  expect(type("KeyW", modifier).defaultPrevented).toBe(false);
  window.dispatchEvent(new CustomEvent("stoa-app-shortcut", { detail: "closePane" }));
  expect(run).not.toHaveBeenCalled();
  dialog.remove();
  window.dispatchEvent(new CustomEvent("stoa-app-shortcut", { detail: "closePane" }));
  expect(run).toHaveBeenCalledExactlyOnceWith("closePane");
});

test("Pane overlays block destructive shortcuts and native menu actions", () => {
  const { run, type, modifier } = setup(true, true);
  const close = openPaneOverlay({ layer: 20 });
  expect(type("KeyW", modifier).defaultPrevented).toBe(false);
  window.dispatchEvent(new CustomEvent("stoa-app-shortcut", { detail: "closePane" }));
  expect(run).not.toHaveBeenCalled();
  close();
  window.dispatchEvent(new CustomEvent("stoa-app-shortcut", { detail: "closePane" }));
  expect(run).toHaveBeenCalledExactlyOnceWith("closePane");
});

test("web rejects native events and removing listeners clears the prefix", () => {
  const { run, type, modifier } = setup(false, false);
  window.dispatchEvent(new CustomEvent("stoa-app-shortcut", { detail: "closePane" }));
  type("KeyK", modifier);
  cleanup?.();
  expect(type("KeyW").defaultPrevented).toBe(false);
  expect(run).not.toHaveBeenCalled();
});

test("native menu actions respect active IME composition", () => {
  const { run, input } = setup(true, true);
  input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  window.dispatchEvent(new CustomEvent("stoa-app-shortcut", { detail: "closePane" }));
  expect(run).not.toHaveBeenCalled();
  input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  window.dispatchEvent(new CustomEvent("stoa-app-shortcut", { detail: "closePane" }));
  expect(run).toHaveBeenCalledExactlyOnceWith("closePane");
});

test("Windows preserves shell Ctrl+C/D and AltGr input", () => {
  const { run, type } = setup(true, false);
  expect(type("KeyC", { ctrlKey: true }).defaultPrevented).toBe(false);
  expect(type("KeyD", { ctrlKey: true }).defaultPrevented).toBe(false);
  expect(type("KeyW", { ctrlKey: true, altKey: true }).defaultPrevented).toBe(false);
  expect(type("KeyW", { metaKey: true }).defaultPrevented).toBe(false);
  expect(run).not.toHaveBeenCalled();
});

test("Desktop switches Tabs with each platform's own chords", () => {
  const mac = { desktop: true, mac: true };
  const windows = { desktop: true, mac: false };
  const key = (code: string, extra: Partial<KeyboardEvent> = {}) => ({
    code,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...extra,
  });
  expect(tabNavigation(key("BracketRight", { metaKey: true, shiftKey: true }), mac)).toBe(
    "nextTab",
  );
  expect(tabNavigation(key("BracketLeft", { metaKey: true, shiftKey: true }), mac)).toBe(
    "previousTab",
  );
  // Cmd+[ without Shift stays free, as do Windows chords on macOS.
  expect(tabNavigation(key("BracketLeft", { metaKey: true }), mac)).toBeNull();
  expect(tabNavigation(key("Tab", { ctrlKey: true }), mac)).toBeNull();
  expect(tabNavigation(key("Tab", { ctrlKey: true }), windows)).toBe("nextTab");
  expect(tabNavigation(key("Tab", { ctrlKey: true, shiftKey: true }), windows)).toBe("previousTab");
  expect(tabNavigation(key("PageDown", { ctrlKey: true }), windows)).toBe("nextTab");
  expect(tabNavigation(key("PageUp", { ctrlKey: true }), windows)).toBe("previousTab");
  expect(tabNavigation(key("Tab", { ctrlKey: true, altKey: true }), windows)).toBeNull();
  expect(tabNavigation(key("Tab", { ctrlKey: true }), { desktop: false, mac: false })).toBeNull();
});

test("the Desktop menu's Tab and reopen actions run like the other native actions", () => {
  const { run } = setup(true, true);
  window.dispatchEvent(new CustomEvent("stoa-app-shortcut", { detail: "nextTab" }));
  window.dispatchEvent(new CustomEvent("stoa-app-shortcut", { detail: "previousTab" }));
  window.dispatchEvent(new CustomEvent("stoa-app-shortcut", { detail: "reopenClosed" }));
  expect(run.mock.calls).toEqual([["nextTab"], ["previousTab"], ["reopenClosed"]]);
});

test("reopenClosed does not trigger on repeat hold and keeps unshifted Cmd+T as newTab", () => {
  const { run, type, modifier } = setup(true, true);
  expect(type("KeyT", { ...modifier, shiftKey: true, key: "ㅆ" }).defaultPrevented).toBe(true);
  expect(type("KeyT", { ...modifier, shiftKey: true, repeat: true }).defaultPrevented).toBe(true);
  expect(run).toHaveBeenCalledExactlyOnceWith("reopenClosed");
  window.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyT", key: "T" }));
  expect(type("KeyT", modifier).defaultPrevented).toBe(true);
  expect(run).toHaveBeenLastCalledWith("newTab");
  expect(run).toHaveBeenCalledTimes(2);
});

test("formats reopenClosed chords for each platform and browser hint", () => {
  const root = document.documentElement;
  const restore = () => {
    delete root.dataset.client;
    delete root.dataset.nativePlatform;
  };
  try {
    root.dataset.client = "desktop";
    root.dataset.nativePlatform = "macos";
    expect(shortcutLabel("reopenClosed")).toBe("⇧⌘T");
    expect(prefixKeyLabel("reopenClosed")).toBe("⇧T");

    root.dataset.nativePlatform = "windows";
    expect(shortcutLabel("reopenClosed")).toBe("Ctrl+Shift+T");
    expect(prefixKeyLabel("reopenClosed")).toBe("Shift+T");

    root.dataset.client = "web";
    root.dataset.nativePlatform = "macos";
    expect(shortcutLabel("reopenClosed")).toBe("⌘K → ⇧T");

    root.dataset.nativePlatform = "windows";
    expect(shortcutLabel("reopenClosed")).toBe("Ctrl+K → Shift+T");
  } finally {
    restore();
  }
});
