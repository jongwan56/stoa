import type { AgentModelDefinition } from "@stoa/agent-protocol/agent-types";

/** The model with its default effort named, when it only marks one of its levels as the default. */
function withDefaultEffort(model: AgentModelDefinition): AgentModelDefinition {
  const marked =
    model.defaultThinkingOptionId ?? model.thinkingOptions?.find((o) => o.isDefault)?.id;
  return marked === model.defaultThinkingOptionId
    ? model
    : { ...model, defaultThinkingOptionId: marked };
}

/**
 * A Host's model list as the pickers use it: each id once, as first listed, and a model that
 * marks one of its effort levels as the default but names none gets that level as its default.
 */
export function readModelCatalog(models: readonly AgentModelDefinition[]): AgentModelDefinition[] {
  const byId = new Map<string, AgentModelDefinition>();
  for (const model of models) if (!byId.has(model.id)) byId.set(model.id, withDefaultEffort(model));
  return [...byId.values()];
}
