import { darkHighlightColors, lightHighlightColors } from "@stoa/agent-core/highlight";
import { type Accessor, signal } from "@stoa/view";

/**
 * The colors of the Agent Pane's code. Stoa marks its dark theme with the `dark` class on the
 * document root; a code surface carries the theme's highlight palette as `--syntax-<role>`
 * variables and each colored token reads the variable of its role, so a theme change recolors
 * every surface without drawing it again.
 */

let theme: Accessor<boolean> | undefined;

/** Whether Stoa shows its dark theme, following the document root's class as it changes. */
export function darkTheme(): boolean {
  if (!theme) {
    const root = document.documentElement;
    const dark = signal(root.classList.contains("dark"));
    // One watcher for the page's lifetime, started by the first surface that needs the theme.
    new MutationObserver(() => dark.set(root.classList.contains("dark"))).observe(root, {
      attributes: true,
      attributeFilter: ["class"],
    });
    theme = dark;
  }
  return theme();
}

type Variables = Record<`--syntax-${string}`, string>;

const variablesOf = (palette: Record<string, string>): Variables =>
  Object.fromEntries(
    Object.entries(palette).map(([role, color]) => [`--syntax-${role}`, color]),
  ) as Variables;
const lightVariables = variablesOf(lightHighlightColors);
const darkVariables = variablesOf(darkHighlightColors);

/** The variables a code surface sets for the current theme. */
export function syntaxVariables(): Variables {
  return darkTheme() ? darkVariables : lightVariables;
}

const roles = new Set(Object.keys(lightHighlightColors));

/** The color of a token in `role`; none for plain text or a role the palette has no color for. */
export function roleColor(role: string | null | undefined): string | undefined {
  return role && roles.has(role) ? `var(--syntax-${role})` : undefined;
}

/** The stylesheet class of a token in `role`, backed by `--syntax-<role>`. */
export function roleClass(role: string | null | undefined): string | undefined {
  return role && roles.has(role) ? `syn-${role}` : undefined;
}
