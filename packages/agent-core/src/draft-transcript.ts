import type { DraftAgentSetup } from "@stoa/agent-core/pane-target";
import type { AgentCapabilityFlags } from "@stoa/agent-protocol/agent-types";
import type { AgentScreenAgent } from "./conversation-state";
import { firstPromptMessage, type PendingCreateAttempt } from "./create-agent";
import { NO_TURN, type TurnView, turnView } from "./live-turn";
import type { PendingMessageSubmission } from "./submission-state";
import type { StreamItem } from "./transcript";

/** The new session a draft Pane composes, shown in the Tab `tabId` until it is created. */
export interface DraftPane {
  tabId: string;
  workspaceId: string;
  draftId: string;
  setup?: DraftAgentSetup;
}

/** While its first answer streams, a draft offers none of an agent's other abilities. */
export const DRAFT_CAPABILITIES = {
  supportsStreaming: true,
  supportsSessionPersistence: false,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: false,
  supportsRewindConversation: false,
  supportsRewindFiles: false,
  supportsRewindBoth: false,
} satisfies AgentCapabilityFlags;

/** The conversation a draft Pane shows while its first prompt becomes an agent. */
export interface DraftPreview {
  agent: AgentScreenAgent;
  /** The first prompt's row, or none for an empty prompt. */
  rows: StreamItem[];
  /** The first prompt, still on its way. */
  sending: readonly PendingMessageSubmission[];
  turn: TurnView;
}

/**
 * What a draft shows while `attempt` is with the Host: the prompt, still marked as being sent,
 * and a turn starting. Nothing while no prompt is on its way to `place.serverId`, or without a
 * working directory.
 */
export function draftPreview(
  attempt: PendingCreateAttempt | undefined,
  place: { serverId: string; tabId: string; cwd: string | null },
): DraftPreview | null {
  const { serverId, tabId, cwd } = place;
  if (!attempt || attempt.lifecycle === "abandoned" || attempt.serverId !== serverId || !cwd)
    return null;
  const empty = !attempt.text && !attempt.images?.length && !attempt.attachments?.length;
  return {
    agent: { id: tabId, serverId, cwd, status: "running", capabilities: DRAFT_CAPABILITIES },
    rows: empty ? [] : [firstPromptMessage(attempt)],
    sending: [{ clientMessageId: attempt.clientMessageId }],
    turn: turnView(NO_TURN, true),
  };
}
