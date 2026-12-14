import { type Accessor, computed } from "@stoa/view/reactive";
import type { Agent } from "./pane-snapshot";

type PaneIdentity = Pick<Agent, "serverId" | "id" | "status" | "cwd">;
type PaneMetadata = Partial<
  Pick<
    Agent,
    | "provider"
    | "workspaceId"
    | "capabilities"
    | "currentModeId"
    | "model"
    | "thinkingOptionId"
    | "options"
    | "controls"
    | "lastError"
  >
>;
type ActiveOptions = Pick<
  NonNullable<Agent["runtimeInfo"]>,
  "model" | "modeId" | "thinkingOptionId"
>;

export type AgentScreenAgent = PaneIdentity &
  PaneMetadata & {
    runtimeInfo?: ActiveOptions | null;
    projectPlacement?: {
      projectKey?: string;
      projectName?: string;
      checkout?: { cwd?: string; isGit?: boolean };
    } | null;
  };

export type ConversationSync =
  | { status: "idle" }
  | { status: "reconnecting" }
  | { status: "catching_up"; ui: "overlay" | "status" | "silent" };

interface ConversationStateInput {
  agent: AgentScreenAgent | null;
  pendingAgent?: AgentScreenAgent;
  connected: boolean;
  archived: boolean;
  visible: boolean;
  history: "cold" | "painted" | "synced";
}

export function conversationState(
  input: ConversationStateInput,
  lastAgent: AgentScreenAgent | null,
) {
  let agent = input.agent ?? input.pendingAgent ?? null;
  if (input.pendingAgent && input.agent?.status === "idle")
    agent = { ...input.agent, status: input.pendingAgent.status };

  if (agent && !input.archived && !input.pendingAgent && input.history === "cold")
    return { agent: null, sync: null };
  agent ??= lastAgent;
  if (!agent) return { agent: null, sync: null };

  let sync: ConversationSync = { status: "idle" };
  if (!input.archived && !input.connected) sync = { status: "reconnecting" };
  else if (!input.archived && input.history !== "synced") {
    const ui = input.pendingAgent
      ? "silent"
      : input.history === "cold"
        ? "overlay"
        : input.visible
          ? "silent"
          : "status";
    sync = { status: "catching_up", ui };
  }
  return { agent, sync };
}

/**
 * `conversationState` kept current: the agent last shown stays while its Pane reattaches to its
 * Host, until the Pane shows another conversation (`paneKey`).
 */
export function followConversationState(
  paneKey: Accessor<string>,
  input: Accessor<ConversationStateInput>,
): Accessor<ReturnType<typeof conversationState>> {
  let last: { paneKey: string; agent: AgentScreenAgent | null } | undefined;
  return computed(() => {
    const key = paneKey();
    if (last?.paneKey !== key) last = { paneKey: key, agent: null };
    const view = conversationState(input(), last.agent);
    if (view.agent) last.agent = view.agent;
    return view;
  });
}
