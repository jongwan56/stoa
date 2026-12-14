/**
 * Archiving a Pane's agent, as its `/clear` and `/exit` do, and which agents are still being
 * archived, across every Pane of this browser, so a Pane covers its conversation meanwhile.
 */
import { text } from "@stoa/agent-core/i18n/text";
import { signal } from "@stoa/view/reactive";
import type { PaneModel } from "./pane-model";

interface ArchiveAgentInput {
  serverId: string;
  agentId: string;
}

const id = ({ serverId, agentId }: ArchiveAgentInput) => `${serverId}:${agentId}`;

/** The sessions whose archive request is still out. */
const archiving = signal<ReadonlySet<string>>(new Set());

function mark(session: string, pending: boolean) {
  archiving.update((sessions) => {
    const next = new Set(sessions);
    if (pending) next.add(session);
    else next.delete(session);
    return next;
  });
}

/** Whether the agent's archive request is still out; followed reactively. */
export function isArchivingAgent(input: ArchiveAgentInput): boolean {
  return archiving().has(id(input));
}

/** Asks the Pane's Host to archive the agent, through the Pane `model`'s client. */
export async function archiveAgent(model: PaneModel, input: ArchiveAgentInput): Promise<void> {
  const client = model.serverId === input.serverId ? model.client.peek() : null;
  if (!client) throw new Error(text("common.errors.daemonClientUnavailable"));
  mark(id(input), true);
  try {
    await client.archiveAgent(input.agentId);
  } finally {
    mark(id(input), false);
  }
}
