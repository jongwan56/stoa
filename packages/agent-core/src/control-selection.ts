import { formatThinkingOptionLabel } from "@stoa/agent-core/agent-controls/labels";
import { text } from "@stoa/agent-core/i18n/text";
import type { AgentModelDefinition, ProviderSnapshotEntry } from "@stoa/agent-protocol/agent-types";

/** The controls whose tooltip says what they do, beyond their name. */
export type HintedControl = "mode" | "model" | "thinking";

/** What a model, thinking or mode control does, as its tooltip says. */
export function controlHint(control: HintedControl): string {
  return text(`agentControls.hints.${control}`);
}

/** The palette a provider option's icon takes while it is not at its default. */
export type FeatureAccent = "blue" | "green" | "yellow";

const accents = new Map<string, FeatureAccent>([
  ["fast_mode", "yellow"],
  ["service_tier", "yellow"],
  ["plan_mode", "blue"],
  ["auto_accept", "green"],
]);

/** Speed and fast mode warn, plan mode is the primary color, auto-accept succeeds; others stay. */
export function featureAccent(featureId: string): FeatureAccent | null {
  return accents.get(featureId) ?? null;
}

/**
 * A model's name without the catalog path a provider may put before it ("team/atlas" is
 * "atlas"). A slash in the model's own words ("20 tok/s") stays: a path part has no space.
 */
export function shortModelLabel(label: string): string {
  let rest = label;
  for (;;) {
    const slash = rest.indexOf("/");
    if (slash <= 0 || slash === rest.length - 1 || /\s/.test(rest.slice(0, slash + 2))) return rest;
    rest = rest.slice(slash + 1);
  }
}

/** The catalog's entry for `provider`. */
export function catalogEntry(
  entries: readonly ProviderSnapshotEntry[] = [],
  provider?: string | null,
): ProviderSnapshotEntry | null {
  return (provider && entries.find((entry) => entry.provider === provider)) || null;
}

/** A model id the Host reported, or nothing when it is empty. */
function given(id: string | null | undefined): string | null {
  return id?.trim() || null;
}

interface CatalogLookup {
  find(id: string | null): AgentModelDefinition | undefined;
  fallback: AgentModelDefinition | undefined;
}

const lookups = new WeakMap<readonly AgentModelDefinition[], CatalogLookup>();

/** Finds a model by its id, or else by an alias, the first listed winning; cached per catalog. */
function lookup(models: readonly AgentModelDefinition[]): CatalogLookup {
  let found = lookups.get(models);
  if (found) return found;
  const byId = new Map<string, AgentModelDefinition>();
  const byAlias = new Map<string, AgentModelDefinition>();
  for (const definition of models) {
    if (!byId.has(definition.id)) byId.set(definition.id, definition);
    for (const alias of definition.aliases ?? [])
      if (!byAlias.has(alias)) byAlias.set(alias, definition);
  }
  found = {
    find: (id) => (id === null ? undefined : (byId.get(id) ?? byAlias.get(id))),
    fallback: models.find((model) => model.isDefault),
  };
  lookups.set(models, found);
  return found;
}

const emptyCatalog: readonly AgentModelDefinition[] = [];

export interface AgentModelChoice {
  /** The catalog's model the agent runs, if the catalog knows it. */
  model: AgentModelDefinition | null;
  /** The model id to show as chosen: the catalog's, or what the agent was asked to run. */
  modelId: string | null;
  modelLabel: string;
  /** The chosen model's effort levels. */
  efforts: NonNullable<AgentModelDefinition["thinkingOptions"]> | null;
  effortId: string | null;
  effortLabel: string;
}

/**
 * Which model and effort an agent's controls show. What the agent reports running wins over what
 * it was asked to run; a model the catalog cannot describe still shows by its id. An effort the
 * running model does not offer falls back to the one asked for, then the model's default, then its
 * first; `default` asks for the model's default.
 */
export function agentModelChoice({
  models,
  runningModel,
  askedModel,
  runningEffort,
  askedEffort,
}: {
  models: readonly AgentModelDefinition[] | null;
  runningModel?: string | null;
  askedModel?: string | null;
  runningEffort?: string | null;
  askedEffort?: string | null;
}): AgentModelChoice {
  const catalog = lookup(models ?? emptyCatalog);
  const running = given(runningModel);
  const asked = given(askedModel) ?? running;
  const model =
    catalog.find(running) ?? (asked === null ? catalog.fallback : catalog.find(asked)) ?? null;

  const efforts = model?.thinkingOptions ?? null;
  const wanted =
    askedEffort && askedEffort !== "default" ? askedEffort : model?.defaultThinkingOptionId;
  const effort =
    efforts?.find(({ id }) => id === runningEffort) ??
    efforts?.find(({ id }) => id === wanted) ??
    efforts?.[0];
  const effortId = effort?.id ?? wanted ?? null;
  let effortLabel = text("agentControls.thinking.unknown");
  if (effort) effortLabel = formatThinkingOptionLabel(effort);
  else if (effortId) effortLabel = formatThinkingOptionLabel({ id: effortId });

  return {
    model,
    modelId: model?.id ?? asked,
    modelLabel: model?.label ?? asked ?? text("providerSelection.defaultModel"),
    efforts,
    effortId,
    effortLabel,
  };
}
