import { overlayOpen } from "@stoa/agent-core/overlays";
import { text } from "@/i18n/text";

export const shortcutNames = {
  newWorkspace: text("shortcuts.actions.newWorkspace"),
  newTab: text("shortcuts.actions.newTab"),
  closePane: text("shortcuts.actions.closePane"),
  splitHorizontal: text("shortcuts.actions.splitHorizontal"),
  splitVertical: text("shortcuts.actions.splitVertical"),
  settings: text("shortcuts.actions.settings"),
  handleAndNext: text("shortcuts.actions.handleAndNext"),
  nextAttention: text("shortcuts.actions.nextAttention"),
} as const;

export const APP_SHORTCUTS = [
  {
    action: "newWorkspace",
    group: "workspace",
    code: "KeyN",
    key: "n",
    label: shortcutNames.newWorkspace,
  },
  { action: "newTab", group: "workspace", code: "KeyT", key: "t", label: shortcutNames.newTab },
  {
    action: "reopenClosed",
    group: "workspace",
    code: "KeyT",
    key: "t",
    shift: true,
    label: text("shortcuts.actions.reopenClosed"),
  },
  { action: "closePane", group: "pane", code: "KeyW", key: "w", label: shortcutNames.closePane },
  {
    action: "splitHorizontal",
    group: "pane",
    code: "Backslash",
    key: "\\",
    label: shortcutNames.splitHorizontal,
  },
  {
    action: "splitVertical",
    group: "pane",
    code: "Minus",
    key: "-",
    label: shortcutNames.splitVertical,
  },
  {
    action: "settings",
    group: "workspace",
    code: "Comma",
    key: ",",
    label: shortcutNames.settings,
  },
  // Beside each other on the home row: done with this Agent and on, or on to the next one.
  {
    action: "handleAndNext",
    group: "agent",
    code: "KeyJ",
    key: "j",
    label: shortcutNames.handleAndNext,
  },
  {
    action: "nextAttention",
    group: "agent",
    code: "Semicolon",
    key: ";",
    label: shortcutNames.nextAttention,
  },
  // Desktop takes these Tab chords as the platform defines them (`tabNavigation`); browsers use
  // the Cmd/Ctrl+K chord with the bracket keys.
  {
    action: "previousTab",
    group: "workspace",
    code: "BracketLeft",
    key: "[",
    label: text("shortcuts.actions.previousTab"),
    webOnly: true,
  },
  {
    action: "nextTab",
    group: "workspace",
    code: "BracketRight",
    key: "]",
    label: text("shortcuts.actions.nextTab"),
    webOnly: true,
  },
] as const;

export type AppShortcutAction = (typeof APP_SHORTCUTS)[number]["action"];
export type ShortcutEnvironment = { desktop: boolean; mac: boolean };

export function shortcutEnvironment(): ShortcutEnvironment {
  const root = document.documentElement;
  return {
    desktop: root.dataset.client === "desktop",
    mac: root.dataset.nativePlatform
      ? root.dataset.nativePlatform === "macos"
      : /Mac|iPhone|iPad/.test(navigator.platform),
  };
}

/** The second step of a browser prefix chord: `⇧T` or `Shift+T` for shifted chords, else `T`. */
export function prefixKeyLabel(action: AppShortcutAction) {
  const shortcut = APP_SHORTCUTS.find((item) => item.action === action);
  if (!shortcut) return "";
  const key = shortcut.key.toUpperCase();
  if (!("shift" in shortcut && shortcut.shift)) return key;
  return shortcutEnvironment().mac ? `⇧${key}` : `Shift+${key}`;
}

/** The chord in the platform's own notation: ⌘N and ⇧⌘] on macOS, Ctrl+N elsewhere. */
export function shortcutLabel(action: AppShortcutAction, environment = shortcutEnvironment()) {
  const shortcut = APP_SHORTCUTS.find((item) => item.action === action);
  if (!shortcut) return "";
  const { desktop, mac } = environment;
  const key = shortcut.key.toUpperCase();
  const shifted = "shift" in shortcut && shortcut.shift;
  if (desktop && (action === "previousTab" || action === "nextTab")) {
    if (mac) return `⇧⌘${shortcut.key}`;
    return action === "nextTab" ? "Ctrl+Tab" : "Ctrl+Shift+Tab";
  }
  if (mac) {
    if (desktop) return shifted ? `⇧⌘${key}` : `⌘${key}`;
    return shifted ? `⌘K → ⇧${key}` : `⌘K → ${key}`;
  }
  if (desktop) return shifted ? `Ctrl+Shift+${key}` : `Ctrl+${key}`;
  return shifted ? `Ctrl+K → Shift+${key}` : `Ctrl+K → ${key}`;
}

/** A chord to show beside a menu command: Desktop chords only, since browsers need the prefix. */
export function menuShortcutLabel(action: AppShortcutAction) {
  return shortcutEnvironment().desktop ? shortcutLabel(action) : null;
}

/**
 * The Desktop Tab chords of each platform: Cmd+Shift+[ and ] on macOS, as in Safari and Terminal
 * (the macOS menu binds them too, and acts on them when the page leaves them), and Ctrl+Tab,
 * Ctrl+Shift+Tab, Ctrl+PageUp and Ctrl+PageDown on Windows.
 */
export function tabNavigation(
  event: Pick<KeyboardEvent, "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  { desktop, mac }: ShortcutEnvironment,
): "previousTab" | "nextTab" | null {
  if (!desktop || event.altKey) return null;
  if (mac) {
    if (!event.metaKey || !event.shiftKey || event.ctrlKey) return null;
    if (event.code === "BracketLeft") return "previousTab";
    if (event.code === "BracketRight") return "nextTab";
    return null;
  }
  if (!event.ctrlKey || event.metaKey) return null;
  if (event.code === "Tab") return event.shiftKey ? "previousTab" : "nextTab";
  if (event.shiftKey) return null;
  if (event.code === "PageUp") return "previousTab";
  if (event.code === "PageDown") return "nextTab";
  return null;
}

export function hasShortcutOverlay() {
  return (
    // The panel registers its modals and menus with its own overlay root.
    overlayOpen() ||
    Boolean(document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]'))
  );
}

// Capture before xterm/editor handlers so recognized shortcuts never become shell input.
export function installAppShortcuts({
  run,
  pending,
  environment = shortcutEnvironment,
}: {
  run: (action: AppShortcutAction) => void;
  pending: (value: boolean) => void;
  environment?: () => ShortcutEnvironment;
}) {
  let armed = false;
  let composing = false;
  const consumedKeys = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    armed = false;
    clearTimeout(timer);
    pending(false);
  };
  const consume = (event: KeyboardEvent) => {
    event.preventDefault();
    event.stopImmediatePropagation();
    consumedKeys.add(event.code || event.key);
  };
  const keydown = (event: KeyboardEvent) => {
    if (event.repeat && consumedKeys.has(event.code || event.key)) {
      consume(event);
      return;
    }
    if (composing || event.isComposing || event.keyCode === 229 || event.defaultPrevented) {
      cancel();
      return;
    }
    if (hasShortcutOverlay()) {
      cancel();
      return;
    }
    const { desktop, mac } = environment();
    const tabAction = tabNavigation(event, { desktop, mac });
    if (tabAction) {
      consume(event);
      cancel();
      if (!event.repeat) run(tabAction);
      return;
    }
    const primary = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    const plain = !event.metaKey && !event.ctrlKey;
    const unshifted = !event.altKey && !event.shiftKey;
    const shortcut = APP_SHORTCUTS.find(
      (item) =>
        (!desktop || !("webOnly" in item)) &&
        Boolean("shift" in item && item.shift) === event.shiftKey &&
        (event.code ? item.code === event.code : item.key === event.key.toLowerCase()),
    );
    if (!desktop && primary && unshifted && (event.code === "KeyK" || event.key === "k")) {
      consume(event);
      if (event.repeat) return;
      armed = true;
      pending(true);
      clearTimeout(timer);
      timer = setTimeout(cancel, 3000);
      return;
    }
    if (!desktop && armed && ["Meta", "Control", "Shift", "Alt"].includes(event.key)) return;
    const matches = !event.altKey && (desktop ? primary : armed && plain);
    if (matches && shortcut) {
      consume(event);
      cancel();
      if (!event.repeat) run(shortcut.action);
      return;
    }
    if (armed) {
      if (event.key === "Escape") consume(event);
      cancel();
    }
  };
  const keyup = (event: KeyboardEvent) => consumedKeys.delete(event.code || event.key);
  const blur = () => {
    composing = false;
    consumedKeys.clear();
    cancel();
  };
  const nativeAction = (event: Event) => {
    const action: unknown = (event as CustomEvent).detail;
    if (
      environment().desktop &&
      !composing &&
      !hasShortcutOverlay() &&
      APP_SHORTCUTS.some((item) => item.action === action)
    ) {
      cancel();
      run(action as AppShortcutAction);
    }
  };
  const compositionStart = () => {
    composing = true;
    cancel();
  };
  const compositionEnd = () => {
    composing = false;
  };
  window.addEventListener("compositionstart", compositionStart, true);
  window.addEventListener("compositionend", compositionEnd, true);
  window.addEventListener("keydown", keydown, true);
  window.addEventListener("keyup", keyup, true);
  window.addEventListener("blur", blur);
  window.addEventListener("pointerdown", cancel, true);
  document.addEventListener("visibilitychange", cancel);
  window.addEventListener("stoa-app-shortcut", nativeAction);
  return () => {
    cancel();
    window.removeEventListener("compositionstart", compositionStart, true);
    window.removeEventListener("compositionend", compositionEnd, true);
    window.removeEventListener("keydown", keydown, true);
    window.removeEventListener("keyup", keyup, true);
    window.removeEventListener("blur", blur);
    window.removeEventListener("pointerdown", cancel, true);
    document.removeEventListener("visibilitychange", cancel);
    window.removeEventListener("stoa-app-shortcut", nativeAction);
  };
}
