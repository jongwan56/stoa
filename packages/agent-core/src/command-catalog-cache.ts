import { normalizeWorkspacePath } from "@stoa/agent-core/utils/workspace-identity";
import type { AgentProvider } from "@stoa/agent-protocol/agent-types";

/** A Host's slash commands stay current for ten minutes and cached for thirty after use. */
export const COMMANDS_FRESH_FOR = 10 * 60_000;
export const COMMANDS_KEEP_FOR = 30 * 60_000;

/**
 * The setup of a draft whose commands the Host lists: the agent it would start, in the request's
 * `draftConfig` fields.
 */
export interface CommandDraft {
  provider: AgentProvider;
  cwd: string;
  modeId?: string;
  model?: string;
  thinkingOptionId?: string;
  providerOptions?: Record<string, unknown>;
}

/** Every command catalog of one Host starts with this key. */
export function commandCatalogsOf(serverId: string) {
  return ["agentCommands", serverId] as const;
}

/**
 * The catalog of a session, or of a draft's setup: drafts that would start the same agent in the
 * same checkout share one, whichever Pane shows them.
 */
export function commandCatalogKey(of: {
  serverId: string;
  agentId: string;
  draftConfig?: CommandDraft;
}) {
  const host = commandCatalogsOf(of.serverId);
  const draft = of.draftConfig;
  if (!draft) return [...host, "session", of.agentId] as const;
  const { provider, modeId, model, thinkingOptionId, providerOptions } = draft;
  return [
    ...host,
    "draft",
    // `C:\a` and `C:/a` are one checkout.
    normalizeWorkspacePath(draft.cwd) ?? "",
    provider,
    modeId ?? null,
    model ?? null,
    thinkingOptionId ?? null,
    providerOptions ?? null,
  ] as const;
}
