/**
 * An agent, model and effort for one of Stoa's own features on a Host, the Assistant and title
 * generation: the Agent Pane draft's controls, read against the agents the Host lists for them
 * (the Codex and Claude Code it can run) and settled as a new Agent Pane settles them. Each choice
 * goes to the caller, which keeps it as Stoa's own (the Assistant sends it with a conversation's first
 * message, the titles setting saves it), never into the agent's own settings: no Native settings
 * context is provided here.
 */
import { draftChoices, type ProviderCatalogSource } from "@stoa/agent-core/draft-setup";
import { toErrorMessage } from "@stoa/agent-core/request-error";
import type { Toaster } from "@stoa/agent-core/toast";
import { type Accessor, type Child, computed, untrack } from "@stoa/view";
import { DraftAgentControls } from "../agent/agent-controls/agent-controls";
import type { ConversationAgents } from "../conversation";
import type { ConversationAgent } from "../generated/v3-http-api.schema";

export function AgentChoiceControls(props: {
  daemonId: string;
  agents: Accessor<ConversationAgents>;
  /** What is chosen; an unset model or effort is the agent's default. */
  agent: Accessor<ConversationAgent | null>;
  disabled: Accessor<boolean>;
  reload(): void;
  choose(agent: ConversationAgent): void;
  /** Says why a control could not do what was asked. */
  failed(message: string): void;
}): Child {
  const catalog: ProviderCatalogSource = {
    entries: () => {
      const agents = props.agents();
      return agents.status === "ready" ? agents.entries : undefined;
    },
    loading: () => ["idle", "loading"].includes(props.agents().status),
    refreshing: () => false,
    refresh: () => props.reload(),
    refetchIfStale: () => {},
  };
  const opened = computed(
    () => {
      const agent = props.agent();
      return agent
        ? {
            provider: agent.provider,
            model: agent.model ?? null,
            thinkingOptionId: agent.effort ?? null,
          }
        : undefined;
    },
    {
      equals: (a, b) =>
        a?.provider === b?.provider &&
        a?.model === b?.model &&
        a?.thinkingOptionId === b?.thinkingOptionId,
    },
  );
  const choices = draftChoices({
    serverId: props.daemonId,
    catalog,
    connected: () => !props.disabled(),
    initialValues: opened,
  });
  /** What the controls now show, sent as the conversation's: an unpicked model or effort stays the
   * agent's default. */
  const apply = (pick: () => unknown) => {
    pick();
    const { choices: picked } = untrack(choices.fields);
    const chosen = untrack(choices.chosen);
    if (!picked.provider) return;
    props.choose({
      provider: picked.provider,
      ...(chosen.model && picked.model ? { model: picked.model } : {}),
      ...(chosen.thinkingOptionId && picked.effort ? { effort: picked.effort } : {}),
    });
  };
  const controls = computed(() => {
    const base = choices.controls();
    const agent = props.agent();
    // With no model chosen the agent's default runs, so its efforts are the ones to offer, and the
    // effort the Host keeps shows until the person picks a model or another effort.
    const { choices: picked, modelId, effortId } = choices.fields();
    const running = picked.offeredModels.find((model) => model.id === modelId);
    const efforts = base.efforts.length ? base.efforts : (running?.thinkingOptions ?? []);
    const effort = picked.effort || (picked.model ? "" : (agent?.effort ?? "")) || effortId;
    return {
      ...base,
      efforts,
      effort,
      // The Assistant has no modes: it reads and acts only through Stoa's tools.
      modes: [],
      disabled: props.disabled(),
      chooseModel: (id: string) => apply(() => base.chooseModel(id)),
      chooseProviderModel: (provider: string, id: string) => {
        let switched = false;
        apply(() => {
          switched = base.chooseProviderModel(provider, id);
        });
        return switched;
      },
      chooseEffort: (id: string) => apply(() => base.chooseEffort(id)),
    };
  });
  const toast: Toaster = {
    show: () => () => {},
    copied: () => {},
    error: (cause) => props.failed(toErrorMessage(cause)),
  };
  return <DraftAgentControls draft={controls} host={{ toast }} />;
}
