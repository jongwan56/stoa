import { hasText, text } from "@stoa/agent-core/i18n/text";

type Option = { id: string; label?: string | null };
const segment = /^[\w-]+$/;
const effort = new Set(["off", "none", "minimal", "low", "medium", "high", "max", "auto"]);
const original = ({ id, label }: Option) => (label ?? id).trim();

function readable(text: string, separators: RegExp) {
  const spaced = text
    .replace(separators, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .trim()
    .replace(/\s+/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.substring(1).toLowerCase();
}

export function formatAgentModeLabel(option: Option, provider?: string) {
  if (provider && segment.test(provider) && segment.test(option.id)) {
    const key = `agentControls.modes.${provider}.${option.id}`;
    if (hasText(key)) return text(key);
  }
  return readable(original(option), option.label == null ? /[_-]+/g : /_+/g);
}

export function formatThinkingOptionLabel(option: Option) {
  const raw = original(option);
  const name = raw.toLowerCase().replace(/[\s_-]+/g, "");
  if (name === "xhigh" || name === "extrahigh") return text("agentControls.thinking.extraHigh");
  if (effort.has(name)) return text(`agentControls.thinking.options.${name}`);
  return readable(raw, /[_-]+/g);
}
