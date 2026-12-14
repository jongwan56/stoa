/**
 * One line of facts about a Pane's agent for a Pane that shows it without its Composer: the model
 * and effort it runs, its mode and how much of its context window it used, the same facts the
 * Composer's controls show.
 */
import { formatAgentModeLabel } from "@stoa/agent-core/agent-controls/labels";
import { agentModelChoice } from "@stoa/agent-core/control-selection";
import type { PaneModel } from "@stoa/agent-core/pane-model";
import { readProviderCatalog } from "@stoa/agent-core/provider-catalog";
import { contextUsedPercent, shortTokenCount } from "@stoa/agent-core/token-display";
import { type Accessor, computed } from "@stoa/view/reactive";

/** The facts of `agentId` in `model`, kept current; null until the agent names a model. */
export function agentFactsLine(
  model: PaneModel,
  agentId: Accessor<string>,
  active: Accessor<boolean>,
): Accessor<string | null> {
  const agent = computed(() => model.agent(agentId()));
  const catalog = readProviderCatalog({ model, cwd: () => agent()?.cwd, active });
  return computed(() => {
    const facts = agent();
    if (!facts || !(facts.runtimeInfo?.model?.trim() || facts.model?.trim())) return null;
    const models =
      catalog.entries()?.find((entry) => entry.provider === facts.provider)?.models ?? null;
    const selection = agentModelChoice({
      models,
      runningModel: facts.runtimeInfo?.model,
      askedModel: facts.model,
      runningEffort: facts.runtimeInfo?.thinkingOptionId,
      askedEffort: facts.thinkingOptionId,
    });
    const parts = [selection.modelLabel];
    if (selection.effortId) parts.push(selection.effortLabel);

    const modes = facts.availableModes;
    const mode = modes.find(({ id }) => id === facts.currentModeId) ?? modes[0];
    if (mode) parts.push(formatAgentModeLabel(mode, facts.provider));

    const used = facts.lastUsage?.contextWindowUsedTokens;
    const limit = facts.lastUsage?.contextWindowMaxTokens;
    const percent = contextUsedPercent(used, limit);
    if (percent !== null && used != null && limit != null)
      parts.push(
        `${shortTokenCount(used)} / ${shortTokenCount(limit)} tokens (${Math.round(Math.min(percent, 100))}%)`,
      );
    return parts.join(" · ");
  });
}
