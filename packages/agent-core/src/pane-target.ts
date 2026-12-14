import type { FileLocation } from "@stoa/agent-core/host-file-location";
import type { AgentProvider } from "@stoa/agent-protocol/agent-types";

/** The agent a draft Pane starts with: its provider, folder and the settings it was given. */
export type DraftAgentSetup = {
  provider: AgentProvider;
  cwd: string;
  modeId: string | null;
  model: string | null;
  thinkingOptionId: string | null;
  providerOptions: Record<string, unknown>;
};

/**
 * What a Pane shows or opens: a file, the file explorer, an agent, a draft for a new agent, or a
 * subagent read through its parent's provider.
 */
export type PaneTarget =
  | ({ kind: "file" } & FileLocation)
  | { kind: "files"; path?: string }
  | { kind: "agent"; agentId: string }
  | { kind: "draft"; draftId: string; setup?: DraftAgentSetup }
  | { kind: "provider_subagent"; parentAgentId: string; subagentId: string };
