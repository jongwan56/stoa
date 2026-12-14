import { type Accessor, effect, onCleanup } from "@stoa/view";
import { rememberTheme } from "../browser-storage";
import { applyNativeSystemBarsTheme, applyNativeWindowTheme } from "../native-bridge";
import type { AppearanceSettings } from "./device-settings";

/** Applies the app and Terminal themes and Terminal font in effect to the document, following
 * the system appearance while the theme is "system", for the current scope. */
export function appliedTheme(appearance: Accessor<AppearanceSettings>) {
  effect(() => {
    const settings = appearance();
    const root = document.documentElement;
    const preference = settings.theme;
    const terminalPreference = settings.terminalTheme;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const applyTheme = () => {
      if (preference === "system") delete root.dataset.theme;
      else root.dataset.theme = preference;
      const dark = preference === "dark" || (preference === "system" && media.matches);
      root.classList.toggle("dark", dark);
      applyNativeSystemBarsTheme(dark);
      if (terminalPreference === "app") delete root.dataset.terminalTheme;
      else root.dataset.terminalTheme = terminalPreference;
    };
    applyTheme();
    applyNativeWindowTheme(preference);
    // The next launch paints this theme before the app loads (`public/theme-boot.js`).
    rememberTheme(preference);
    if (preference === "system") media.addEventListener("change", applyTheme);
    document.documentElement.style.setProperty(
      "--terminal-font-family",
      settings.terminalFontFamily,
    );
    document.documentElement.style.setProperty(
      "--terminal-font-size",
      `${settings.terminalFontSize}px`,
    );
    onCleanup(() => media.removeEventListener("change", applyTheme));
  });
}
