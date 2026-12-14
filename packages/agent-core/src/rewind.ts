/**
 * Rewinding the agent to one of the user's messages, which the agent does itself: Stoa asks the
 * Host for the agent's own rewind of its conversation, its file changes or both, as the agent's
 * CLI offers them, and never imitates one the agent lacks.
 */
import { text } from "@stoa/agent-core/i18n/text";
import type { AgentCapabilityFlags } from "@stoa/agent-protocol/agent-types";
import type { StoaDaemonClient } from "./client";
import { newestPage } from "./native-history-plan";
import type { PaneModel } from "./pane-model";
import { getServices } from "./services";

/** What a rewind takes back, in the Host's words. */
export type RewindMode = "conversation" | "files" | "both";

/** Each rewind and the Host's flag saying the agent offers it, in the order a menu lists them. */
const OFFERS: readonly (readonly [RewindMode, keyof AgentCapabilityFlags])[] = [
  ["conversation", "supportsRewindConversation"],
  ["files", "supportsRewindFiles"],
  ["both", "supportsRewindBoth"],
];

/** The rewinds the agent offers. */
export function offeredRewinds(
  flags: Partial<AgentCapabilityFlags> | null | undefined,
): RewindMode[] {
  return OFFERS.filter(([, flag]) => flags?.[flag] === true).map(([mode]) => mode);
}

/** Whether a rewind takes messages back, which gives the message's words back to the Composer. */
export function rewindsMessages(mode: RewindMode): boolean {
  return mode !== "files";
}

/**
 * The Composer a rewound message's words go back to. `capture` is taken as the rewind starts, and
 * what it returns puts the words in only if the Composer still belongs to the same conversation.
 */
export interface ComposerRestore {
  capture(): (words: string) => void;
}

/** The conversation a rewind happens in, as far as the Pane has it. */
export interface RewindPane {
  client?: StoaDaemonClient | null;
  serverId?: string;
  agentId?: string;
  model?: PaneModel | null;
}

/**
 * Asks the Host for the agent's rewind to the message `messageId`. A rewind that takes messages
 * back then reads the conversation's end after what the Pane already has, so the rewound turns
 * leave it before the words return to the Composer.
 */
export async function rewindAgent(
  { client, serverId, agentId, model }: RewindPane,
  messageId: string | undefined,
  mode: RewindMode,
): Promise<void> {
  const reload = rewindsMessages(mode);
  if (!client || !agentId || !messageId || (reload && !serverId))
    throw new Error(text("common.errors.daemonClientUnavailable"));
  await client.rewindAgent(agentId, messageId, mode);
  if (!reload || !serverId) return;
  const held = model?.conversation(agentId).range.peek();
  await getServices(serverId).history({
    ...newestPage(),
    cursor: held ? { epoch: held.epoch, seq: held.endSeq } : undefined,
  });
}
