import type { AgentModelDefinition } from "@stoa/agent-protocol/agent-types";

export function findModelByReference(models: AgentModelDefinition[] | null, reference: string) {
  if (!models?.length) return null;
  const id = reference.trim();
  if (!id) return null;
  let alias: AgentModelDefinition | null = null;
  for (const entry of models) {
    if (entry.id === id) return entry;
    if (alias === null && entry.aliases?.includes(id)) alias = entry;
  }
  return alias;
}

export function filterSelectableModels(models: AgentModelDefinition[] | null) {
  if (!models) return null;
  return models.filter(({ isSelectable }) => isSelectable !== false);
}
