/** The thinking control and the provider's option controls, as the Composer's controls draw them. */
import { featureGlyph, THINKING_GLYPH } from "@stoa/agent-core/agent-controls/icons";
import {
  type FeatureControls,
  isControlOn,
  selectValue,
  toggleValue,
} from "@stoa/agent-core/agent-controls/option-controls";
import type { StepPresentation } from "@stoa/agent-core/composer-density";
import { controlHint, featureAccent } from "@stoa/agent-core/control-selection";
import { text } from "@stoa/agent-core/i18n/text";
import type { AgentOptionControl, ProviderOptions } from "@stoa/agent-protocol/agent-types";
import { ComboboxItem } from "../overlays/combobox";
import type { ControlItem, ControlSurface } from "./composer-control";
import { featureChoiceLabel, featureLabel, featureTooltip } from "./feature-labels";
import { glyphIcon } from "./glyphs";

const INHERIT = "$inherit";

/** An inherited speed can be fast too. Idle ink is for ordinary speed, regardless of source. */
function optionHighlighted(
  provider: string,
  control: AgentOptionControl,
  options: ProviderOptions,
) {
  if (
    control.type === "select" &&
    control.key === "service_tier" &&
    (provider === "codex" || control.inheritsSettings)
  ) {
    const speed = options[control.key] ?? control.defaultValue;
    return speed === "fast" || speed === "priority" || speed === "ultrafast";
  }
  return isControlOn(control, options);
}

function withInheritedChoice(
  control: AgentOptionControl,
  choices: readonly { value: string; label: string; description?: string }[],
  chosen: unknown,
) {
  const knownChoice = choices.find(({ value }) => value === chosen);
  const current =
    knownChoice ??
    (typeof chosen === "string" && chosen ? { value: chosen, label: chosen } : undefined);
  let inherited = choices.find(({ value }) => value === control.defaultValue)?.label;
  if (typeof control.defaultValue === "boolean") {
    inherited = text(
      control.defaultValue ? "agentControls.features.on" : "agentControls.features.off",
    );
  } else {
    inherited ??= control.defaultValue;
  }
  return {
    choices: [
      {
        value: INHERIT,
        label:
          !current && inherited
            ? text("agentControls.features.inheritedValue", { value: inherited })
            : text("agentControls.features.inherit"),
        description: text("agentControls.features.inheritDescription"),
      },
      ...choices,
      ...(current && !knownChoice ? [current] : []),
    ],
    value: current?.value ?? INHERIT,
  };
}

/** One provider option as a control: named in the App's language, tinted while it stands out. */
function featureItem(provider: string, source: FeatureControls, control: AgentOptionControl) {
  const { key } = control;
  const set = (value: unknown) => source.setOption(key, value);
  const accent = featureAccent(key);
  const shared = {
    id: `option-${key}`,
    testID: `agent-feature-${key}`,
    title: featureLabel(provider, control),
    tooltip: featureTooltip(provider, control),
    glyph: glyphIcon(featureGlyph(provider, control)),
    highlight: accent && optionHighlighted(provider, control, source.options) ? accent : undefined,
  };
  if (control.inheritsSettings) {
    const choices =
      control.type === "toggle"
        ? [
            { value: "true", label: text("agentControls.features.on") },
            { value: "false", label: text("agentControls.features.off") },
          ]
        : control.choices.map((choice) => ({
            ...choice,
            label: featureChoiceLabel(provider, control, choice),
          }));
    const chosen = source.options[key];
    const value =
      control.type === "toggle" && typeof chosen === "boolean"
        ? String(chosen)
        : key === "service_tier" && chosen === "priority"
          ? "fast"
          : chosen;
    const selection = withInheritedChoice(control, choices, value);
    return {
      ...shared,
      ...selection,
      type: "select",
      iconOnly: true,
      accessibilityLabel: `${shared.title}: ${
        selection.choices.find(({ value }) => value === selection.value)?.label ?? shared.title
      }`,
      onChange: (value: string) =>
        set(value === INHERIT ? null : control.type === "toggle" ? value === "true" : value),
    } satisfies ControlItem;
  }
  if (control.type === "toggle")
    return {
      ...shared,
      type: "toggle",
      value: toggleValue(control, source.options),
      onChange: set,
    } satisfies ControlItem;
  return {
    ...shared,
    type: "select",
    value: selectValue(control, source.options),
    choices: control.choices.map((choice) => ({
      ...choice,
      label: featureChoiceLabel(provider, control, choice),
    })),
    iconOnly: control.desktopTrigger === "icon",
    onChange: set,
  } satisfies ControlItem;
}

/** The provider's option controls, in the order the Host listed them. */
export function featureItems(provider: string, source: FeatureControls): ControlItem[] {
  return source.controls.map((control) => featureItem(provider, source, control));
}

/** The thinking levels offered, the chosen one, and the words its control shows. */
export interface EffortChoice {
  levels: readonly { id: string; label: string }[];
  selected: string | undefined;
  shown: string;
  choose(id: string): void;
}

/**
 * The thinking control draws its value in the toolbar while there is room.
 */
export function effortItem(
  effort: EffortChoice,
  { showThinkingLabel, showCarets }: StepPresentation,
  surface: ControlSurface,
): ControlItem {
  const choices = effort.levels.map(({ id, label }) => ({ value: id, label }));
  const chosen = choices.find(({ value }) => value === effort.selected) ?? choices[0];
  const glyph = glyphIcon(THINKING_GLYPH);
  return {
    type: "select",
    id: "thinking",
    testID: surface === "sheet" ? "agent-controls-thinking" : "agent-thinking-selector",
    title: text("agentControls.thinking.title"),
    tooltip: controlHint("thinking"),
    accessibilityLabel: text("agentControls.thinking.selectWithValue", { value: effort.shown }),
    glyph,
    choices,
    value: chosen?.value ?? null,
    iconOnly: !showThinkingLabel,
    showCaret: showCarets,
    minWidth: 200,
    renderOption: (option) => (
      <ComboboxItem label={() => option().label} leadingSlot={glyph({ size: 16 })} />
    ),
    onChange: effort.choose,
  };
}
