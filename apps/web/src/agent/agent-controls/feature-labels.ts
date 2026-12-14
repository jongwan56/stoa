import { hasText, text } from "@stoa/agent-core/i18n/text";
import type { AgentOptionControl } from "@stoa/agent-protocol/agent-types";

/**
 * A provider option control's words in the App's language. The runtime names its controls in
 * English; the App names the ones it knows by the provider ID, feature ID and option IDs on the
 * wire, and keeps the runtime's words for the rest. A feature ID means only what its provider
 * defines: another provider may use the same ID with its own meaning and state-dependent words.
 */

const KEY_PART = /^[\w-]+$/;

function translated(provider: string, path: string[], fallback: string): string {
  const parts = [provider, ...path];
  if (!parts.every((part) => KEY_PART.test(part))) return fallback;
  const key = `agentControls.features.options.${parts.join(".")}`;
  return hasText(key) ? text(key) : fallback;
}

/** The control's name. */
export function featureLabel(
  provider: string,
  control: Pick<AgentOptionControl, "key" | "label">,
): string {
  return translated(provider, [control.key, "label"], control.label);
}

/** What the control does, as its tooltip says; its name when the runtime gives no tooltip. */
export function featureTooltip(
  provider: string,
  control: Pick<AgentOptionControl, "key" | "label" | "tooltip">,
): string {
  if (control.tooltip === undefined) return featureLabel(provider, control);
  return translated(provider, [control.key, "tooltip"], control.tooltip);
}

/** A select control's choice. */
export function featureChoiceLabel(
  provider: string,
  control: Pick<AgentOptionControl, "key">,
  choice: { value: string; label: string },
): string {
  return translated(provider, [control.key, "choices", choice.value], choice.label);
}
