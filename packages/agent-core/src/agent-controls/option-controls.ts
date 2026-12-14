import type { AgentOptionControl, ProviderOptions } from "@stoa/agent-protocol/agent-types";

type Toggle = Extract<AgentOptionControl, { type: "toggle" }>;
type Select = Extract<AgentOptionControl, { type: "select" }>;

/** The provider's option controls in a Composer: the controls, their values, and how to set one. */
export type FeatureControls = {
  controls: AgentOptionControl[];
  options: ProviderOptions;
  setOption(key: string, value: unknown): void | Promise<void>;
  refresh?(): Promise<void>;
};

/** Clearing either speed override returns the Pane to the provider's settings. */
export function isSpeedOverrideReset(key: string, value: unknown): boolean {
  return value === null && (key === "service_tier" || key === "fast_mode");
}

/** Whether a toggle is on: its value when one is set, else its default, else off. */
export function toggleValue(control: Toggle, values: ProviderOptions): boolean {
  const value = values[control.key];
  return value === true || (value !== false && control.defaultValue === true);
}

/**
 * The choice a select shows: the value set when it is one of its choices (a value a newer Host
 * added is not), else its default, else none.
 */
export function selectValue(control: Select, values: ProviderOptions) {
  const value = values[control.key];
  return (
    control.choices.find((choice) => choice.value === value)?.value ?? control.defaultValue ?? null
  );
}

/** Whether a control stands out: a toggle that is on, or a select off its default. */
export function isControlOn(control: AgentOptionControl, values: ProviderOptions): boolean {
  if (control.type === "toggle") return toggleValue(control, values);
  const choice = selectValue(control, values);
  return choice !== null && choice !== control.defaultValue;
}
