/**
 * What the conversation panel reads of its Pane's agent: the agent as the panel draws it, how far
 * its history is in, whether it is archived or asks for attention; a draft's first prompt handed to
 * the agent it created; and how the conversation was entered, which says where it opens.
 */
import type { AgentScreenAgent } from "@stoa/agent-core/conversation-state";
import { awaitsHandoff, finishHandoff } from "@stoa/agent-core/create-agent";
import type { PaneModel } from "@stoa/agent-core/pane-model";
import type { Agent } from "@stoa/agent-core/pane-snapshot";
import type { ConversationEntry } from "@stoa/agent-core/stream-viewport";
import { type Accessor, computed, effect, untrack } from "@stoa/view";

export type RouteAnchor = ConversationEntry | null;

export type PaneState = {
  cached: boolean;
  agent: AgentScreenAgent | null;
  history: "cold" | "painted" | "synced";
  archivedAt: Date | null;
  needsAttention: boolean;
  attentionReason: NonNullable<Agent["attentionReason"]> | null;
};

type Placement = AgentScreenAgent["projectPlacement"];

const coldPane: PaneState = {
  cached: false,
  agent: null,
  history: "cold",
  archivedAt: null,
  needsAttention: false,
  attentionReason: null,
};

function toPanelAgent(agent: Agent): AgentScreenAgent | null {
  const { id, serverId, cwd, status } = agent;
  if (!id || !serverId || !cwd || !status) return null;
  const {
    provider,
    workspaceId,
    capabilities,
    currentModeId,
    model,
    thinkingOptionId,
    runtimeInfo,
    options,
    controls,
    lastError,
    projectPlacement,
  } = agent;
  return {
    id,
    serverId,
    cwd,
    status,
    provider,
    workspaceId,
    capabilities,
    currentModeId,
    model,
    thinkingOptionId,
    runtimeInfo,
    options,
    controls,
    lastError: lastError ?? null,
    projectPlacement,
  };
}

function forPane(model: PaneModel, id?: string): PaneState {
  if (!id) return coldPane;
  const history = model.conversation(id).timeline().status;
  const cached = model.agent(id);
  if (!cached) return history === "cold" ? coldPane : { ...coldPane, history };
  return {
    cached: true,
    agent: toPanelAgent(cached),
    history,
    archivedAt: cached.archivedAt ?? null,
    needsAttention: cached.requiresAttention ?? false,
    attentionReason: cached.attentionReason ?? null,
  };
}

function samePlacement(a: Placement, b: Placement) {
  return (
    a === b ||
    (a?.projectKey === b?.projectKey &&
      a?.projectName === b?.projectName &&
      a?.checkout?.cwd === b?.checkout?.cwd &&
      a?.checkout?.isGit === b?.checkout?.isGit)
  );
}

const replicaFields = [
  "id",
  "serverId",
  "cwd",
  "status",
  "provider",
  "workspaceId",
  "capabilities",
  "currentModeId",
  "model",
  "thinkingOptionId",
  "runtimeInfo",
  "options",
  "controls",
  "lastError",
] as const satisfies readonly (keyof AgentScreenAgent)[];

function sameAgent(a: AgentScreenAgent | null, b: AgentScreenAgent | null) {
  if (a === b) return true;
  if (!a || !b) return false;
  for (const key of replicaFields) if (a[key] !== b[key]) return false;
  return samePlacement(a.projectPlacement, b.projectPlacement);
}

/** What the conversation panel shows of the Pane's agent `id`; the same object until that
 * changes. */
export function panelReplica(
  model: PaneModel,
  id: Accessor<string | undefined>,
): Accessor<PaneState> {
  return computed(() => forPane(model, id()), {
    equals: (before, after) =>
      before.cached === after.cached &&
      before.history === after.history &&
      before.archivedAt?.getTime() === after.archivedAt?.getTime() &&
      before.needsAttention === after.needsAttention &&
      before.attentionReason === after.attentionReason &&
      sameAgent(before.agent, after.agent),
  });
}

/**
 * Whether the agent `id` is still being handed the draft's first prompt: until its history is
 * `synced`, which ends the handoff.
 */
export function promptHandoff(
  serverId: string,
  id: Accessor<string | undefined>,
  synced: Accessor<boolean>,
): Accessor<boolean> {
  const handoff = computed(() => {
    const agentId = id();
    return Boolean(agentId && awaitsHandoff(serverId, agentId));
  });
  effect(() => {
    const agentId = id();
    if (agentId && synced() && handoff()) untrack(() => finishHandoff(serverId, agentId));
  });
  return computed(() => handoff() && !synced());
}

/**
 * How the conversation at `address` was entered: first (its history not in yet) or resumed. Taken
 * when the address is first seen, so it holds while the history comes in.
 */
export function conversationEntry(
  address: Accessor<string | null>,
  synced: Accessor<boolean>,
  renderedAgent: Accessor<string | undefined>,
): Accessor<RouteAnchor> {
  let entry: { address: string; reason: "initial-entry" | "resume" } | null = null;
  const route = computed(() => {
    const current = address();
    if (!current) entry = null;
    else if (entry?.address !== current)
      entry = { address: current, reason: untrack(synced) ? "resume" : "initial-entry" };
    return entry;
  });
  return computed(
    () => {
      const taken = route();
      const agentId = renderedAgent();
      if (!taken || !agentId) return null;
      return {
        reason: taken.reason,
        agentId,
        requestKey: `${taken.address}:${taken.reason}`,
      };
    },
    {
      equals: (a, b) => a === b || (a?.requestKey === b?.requestKey && a?.agentId === b?.agentId),
    },
  );
}
