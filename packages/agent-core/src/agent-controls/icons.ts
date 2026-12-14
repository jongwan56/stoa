import type { ProviderPresentation } from "@stoa/agent-core/provider-presentation";
import type { AgentMode, AgentOptionControl } from "@stoa/agent-protocol/agent-types";

/**
 * The Lucide glyphs Stoa draws for its agent controls. A provider can name one of the supported
 * glyphs, and Stoa supplies defaults for familiar modes and options by their stable IDs.
 */
export type ControlGlyph =
  | "bot"
  | "eye"
  | "file-pen-line"
  | "lightbulb"
  | "list-todo"
  | "settings-2"
  | "shield"
  | "shield-alert"
  | "shield-check"
  | "shield-ellipsis"
  | "shield-off"
  | "shield-plus"
  | "shield-question-mark"
  | "zap";

/** The thinking control's glyph. */
export const THINKING_GLYPH: ControlGlyph = "lightbulb";

/** The mode glyphs a provider may name, by the PascalCase name it gives. */
const modeGlyphs = new Map<string, ControlGlyph>([
  ["Bot", "bot"],
  ["Eye", "eye"],
  ["FilePenLine", "file-pen-line"],
  ["ListTodo", "list-todo"],
  ["Shield", "shield"],
  ["ShieldAlert", "shield-alert"],
  ["ShieldCheck", "shield-check"],
  ["ShieldEllipsis", "shield-ellipsis"],
  ["ShieldOff", "shield-off"],
  ["ShieldPlus", "shield-plus"],
  ["ShieldQuestionMark", "shield-question-mark"],
]);

const builtInModes = new Map<string, ControlGlyph>([
  ["codex:read-only", "eye"],
  ["codex:default", "shield"],
  ["codex:auto", "shield"],
  ["codex:auto-review", "shield-check"],
  ["codex:full-access", "shield-off"],
  ["claude:default", "shield-question-mark"],
  ["claude:acceptEdits", "file-pen-line"],
  ["claude:plan", "list-todo"],
  ["claude:auto", "shield-check"],
  ["claude:bypassPermissions", "shield-off"],
  ["copilot:plan", "list-todo"],
  ["copilot:https://agentclientprotocol.com/protocol/session-modes#plan", "list-todo"],
  ["copilot:allow-all", "shield-off"],
]);

const optionGlyphs: ReadonlySet<string> = new Set(["list-todo", "shield-check", "zap"]);
const builtInOptions = new Map<string, ControlGlyph>([
  ["codex:service_tier", "zap"],
  ["codex:plan_mode", "list-todo"],
  ["claude:fast_mode", "zap"],
]);

/** A mode's reported glyph, its built-in glyph, or the generic agent. */
export function modeGlyph(
  provider: string,
  mode: AgentMode,
  definitions: readonly ProviderPresentation[],
): ControlGlyph {
  const definition = definitions.find(({ id }) => id === provider);
  const name = mode.icon ?? definition?.modes.find(({ id }) => id === mode.id)?.icon;
  return modeGlyphs.get(name ?? "") ?? builtInModes.get(`${provider}:${mode.id}`) ?? "bot";
}

/** Whether the agent presents this mode as running without approvals. */
export function modeSkipsApprovals(
  provider: string,
  mode: AgentMode,
  definitions: readonly ProviderPresentation[],
): boolean {
  return modeGlyph(provider, mode, definitions) === "shield-off";
}

/** An option's reported glyph, its built-in glyph, or the settings sliders. */
export function featureGlyph(
  provider: string,
  { key, icon }: Pick<AgentOptionControl, "key" | "icon">,
): ControlGlyph {
  if (icon && optionGlyphs.has(icon)) return icon as ControlGlyph;
  // The Host adds this approval toggle for every ACP provider.
  if (key === "auto_accept") return "shield-check";
  return builtInOptions.get(`${provider}:${key}`) ?? "settings-2";
}
