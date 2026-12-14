/**
 * The ids of drafts and the keys their Composers' input is stored under in `stoa-drafts`. Earlier
 * releases stored drafts under these keys, so their form stays.
 */

/** A new Agent draft's id. */
export function newDraftId(): string {
  return `draft_${crypto.randomUUID()}`;
}

/**
 * The key of a Composer's draft: the new Agent draft's own (`draft:<host>:<draft id>`) when it has
 * one, else the agent's (`agent:<host>:<agent id>`).
 */
export function composerDraftKey(composer: {
  serverId: string;
  agentId: string;
  draftId?: string | null;
}): string {
  const host = composer.serverId.trim();
  const draftId = composer.draftId?.trim();
  if (draftId) return `draft:${host}:${draftId}`;
  return `agent:${host}:${composer.agentId.trim()}`;
}
