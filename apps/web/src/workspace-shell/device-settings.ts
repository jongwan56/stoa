import type { WebLinkTarget } from "@stoa/agent-core/external-link";
import { type Accessor, batch, computed, signal } from "@stoa/view";
import { text } from "@/i18n/text";
import { DEVICE_SETTINGS_KEY } from "../browser-storage";

/** How this device shows the app and its Terminals. */
export interface AppearanceSettings {
  theme: "system" | "light" | "dark";
  terminalTheme: "app" | "light" | "dark";
  terminalFontFamily: string;
  terminalFontSize: number;
}

/** What this device keeps for itself: its appearance and where its web links open. */
export interface DevicePreferences extends AppearanceSettings {
  /** Where a web link from a Pane opens when the person does not choose, on devices that have
   * browser Panes. */
  webLinks: WebLinkTarget;
}

/** The preferences in effect, with a count of their saves here that a settings form follows. */
export interface DeviceSettings extends DevicePreferences {
  revision: number;
}

/** What a device uses until it saves its own preferences. */
export const DEFAULT_PREFERENCES: DevicePreferences = {
  theme: "system",
  terminalTheme: "app",
  terminalFontFamily: "Sarasa Term K Nerd Font",
  terminalFontSize: 14,
  webLinks: "pane",
};

const THEMES = new Set(["system", "light", "dark"]);
const TERMINAL_THEMES = new Set(["app", "light", "dark"]);
const WEB_LINK_TARGETS = new Set(["pane", "external"]);

function storedPreferences(): Partial<DevicePreferences> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(DEVICE_SETTINGS_KEY) ?? "{}");
    if (!value || typeof value !== "object") return {};
    const stored = value as Record<string, unknown>;
    const preferences: Partial<DevicePreferences> = {};
    if (typeof stored.theme === "string" && THEMES.has(stored.theme))
      preferences.theme = stored.theme as AppearanceSettings["theme"];
    if (typeof stored.terminalTheme === "string" && TERMINAL_THEMES.has(stored.terminalTheme))
      preferences.terminalTheme = stored.terminalTheme as AppearanceSettings["terminalTheme"];
    if (typeof stored.terminalFontFamily === "string" && stored.terminalFontFamily.trim())
      preferences.terminalFontFamily = stored.terminalFontFamily;
    if (
      typeof stored.terminalFontSize === "number" &&
      Number.isInteger(stored.terminalFontSize) &&
      stored.terminalFontSize > 0
    )
      preferences.terminalFontSize = stored.terminalFontSize;
    if (typeof stored.webLinks === "string" && WEB_LINK_TARGETS.has(stored.webLinks))
      preferences.webLinks = stored.webLinks as WebLinkTarget;
    return preferences;
  } catch {
    return {};
  }
}

/**
 * The app and Terminal appearance and the web link target in effect. Each device keeps its own in
 * this browser, starting from the defaults; `save` stores them here.
 */
export function deviceSettings() {
  const preferences = signal(storedPreferences());
  const revision = signal(0);
  const settings = computed<DeviceSettings>(() => ({
    ...DEFAULT_PREFERENCES,
    ...preferences(),
    revision: revision(),
  }));
  const save = async (next: DevicePreferences) => {
    try {
      localStorage.setItem(DEVICE_SETTINGS_KEY, JSON.stringify(next));
    } catch {
      throw new Error(text("shell.settings.storageUnavailable"));
    }
    batch(() => {
      preferences.set(next);
      revision.update((current) => current + 1);
    });
  };
  return { settings: settings as Accessor<DeviceSettings>, save };
}
