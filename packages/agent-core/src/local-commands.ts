/**
 * The commands Stoa runs itself when a whole message is one of them: `/exit` (or `/quit`, `/q`)
 * archives the agent, and `/clear` (or `/new`) archives it and opens a new draft in its place.
 * They are listed with the agent's own commands, and win over an agent command of the same name.
 * Claude Code clears its conversation itself and goes on in the same Pane, as in its terminal, so
 * its `/clear` is its own.
 */
import type { Agent } from "@stoa/agent-core/pane-snapshot";
import type { DraftAgentSetup } from "@stoa/agent-core/pane-target";

export interface LocalCommand {
  name: string;
  aliases: readonly string[];
  /** What the suggestion list says it does, in the App's language. */
  descriptionKey: "composer.clientCommands.archiveAgent" | "composer.clientCommands.freshDraft";
  /** Stoa's commands take no argument. */
  argumentHint: "";
  /** Archive the agent, or archive it and open a new draft in its place. */
  kind: "archive" | "new-draft";
}

export const LOCAL_COMMANDS: readonly LocalCommand[] = [
  {
    name: "exit",
    aliases: ["quit", "q"],
    descriptionKey: "composer.clientCommands.archiveAgent",
    argumentHint: "",
    kind: "archive",
  },
  {
    name: "clear",
    aliases: ["new"],
    descriptionKey: "composer.clientCommands.freshDraft",
    argumentHint: "",
    kind: "new-draft",
  },
];

/** Stoa's commands for an agent of `provider`: without `/clear` for Claude Code, whose it is. */
export function localCommandsFor(provider: string | null | undefined): readonly LocalCommand[] {
  return provider === "claude"
    ? LOCAL_COMMANDS.filter((command) => command.kind !== "new-draft")
    : LOCAL_COMMANDS;
}

/**
 * The command a message runs: only a message that is nothing but the command, spaces aside, and
 * carries no attachment. Anything else goes to the agent as written.
 */
export function localCommandFor(message: {
  text: string;
  hasAttachments: boolean;
  provider?: string | null;
}): LocalCommand | null {
  if (message.hasAttachments) return null;
  const typed = message.text.trim();
  return (
    localCommandsFor(message.provider).find((command) =>
      [command.name, ...command.aliases].some((name) => `/${name}` === typed),
    ) ?? null
  );
}

type DraftSource = Pick<
  Agent,
  "cwd" | "provider" | "runtimeInfo" | "currentModeId" | "model" | "thinkingOptionId" | "options"
>;

/**
 * A new draft to replace `agent`: the same checkout and provider, its mode, model and effort (the
 * runtime's where the session chose none), and a copy of its options.
 */
export function draftSetupOf(agent: DraftSource): DraftAgentSetup {
  const { runtimeInfo: runtime } = agent;
  return {
    cwd: agent.cwd,
    provider: agent.provider,
    modeId: agent.currentModeId ?? runtime?.modeId ?? null,
    model: agent.model ?? runtime?.model ?? null,
    thinkingOptionId: agent.thinkingOptionId ?? runtime?.thinkingOptionId ?? null,
    providerOptions: { ...agent.options },
  };
}
