/**
 * What a Pane says of an agent it names: the agent's own title, once the agent has given one, and
 * the state its mark shows (running, waiting for an answer, finished unread, failed, done).
 */
import {
  deriveAgentStateBucket,
  type WorkspaceStateBucket,
} from "@stoa/agent-protocol/agent-state-bucket";
import { type Accessor, computed } from "@stoa/view/reactive";
import type { PaneModel } from "./pane-model";
import type { Agent } from "./pane-snapshot";

/** `title` trimmed, or null while it is not the agent's own ("New agent" is a placeholder). */
export function ownTitle(title: string | null | undefined): string | null {
  const words = title?.trim();
  if (!words || words.toLowerCase() === "new agent") return null;
  return words;
}

/**
 * The state an agent's mark shows: a turn in progress (`turnRunning`) counts as running whatever
 * the agent's last reported status; null for an agent the Pane has not heard of.
 */
export function agentStateBucket(
  agent: Agent | undefined,
  turnRunning: boolean,
): WorkspaceStateBucket | null {
  if (!agent?.status) return null;
  const status = turnRunning ? "running" : agent.status;
  return deriveAgentStateBucket({
    ...agent,
    status,
    pendingPermissionCount: agent.pendingPermissions.length,
  });
}

/** The provider, title and state of the Pane's agent `agentId`, kept current. */
export function agentDescriptor(
  model: PaneModel,
  agentId: Accessor<string>,
): Accessor<{ provider: string; label: string | null; state: WorkspaceStateBucket | null }> {
  return computed(() => {
    const id = agentId();
    const agent = model.agent(id);
    return {
      provider: agent?.provider ?? "codex",
      label: ownTitle(agent?.title),
      state: agentStateBucket(agent, model.conversation(id).turn().running),
    };
  });
}
