/**
 * The agent's commands as the conversation links them: a `/name` in an answer that names one of
 * the agent's commands is a link, and pressing it puts the command in the Pane's Composer.
 */
import { commandCatalogKey } from "@stoa/agent-core/command-catalog-cache";
import { type NativeCommand, readAgentCommands } from "@stoa/agent-core/native-command-catalog";
import type { PaneModel } from "@stoa/agent-core/pane-model";
import { paneResources } from "@stoa/agent-core/pane-resources";
import { type Accessor, computed, untrack } from "@stoa/view";
import type { PaneComposer } from "../composer/editing-session";

export type CommandHints = { names: ReadonlySet<string>; insert(command: string): void };

export function matchCommandLink(
  source: string,
  format: "markdown" | "text" | "inline-code" | undefined,
  commands: ReadonlySet<string>,
) {
  if (!source.startsWith("/") || (format !== "markdown" && format !== "inline-code")) return null;
  return commands.has(source.substring(1)) ? source : null;
}

const sameNames = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  a.size === b.size && [...a].every((name) => b.has(name));

/**
 * The command links of the agent `agentId` while `enabled` (a conversation with its Composer):
 * the catalog is read while the Pane is also `shown`, and a link puts its command in the field of
 * `session` if the agent still has it.
 */
export function agentCommandHints(input: {
  model: PaneModel;
  serverId: string;
  agentId: string;
  session: PaneComposer;
  enabled: Accessor<boolean>;
  shown: Accessor<boolean>;
}): Accessor<CommandHints | null> {
  const { model, serverId, agentId, session } = input;
  const catalog = readAgentCommands({
    model,
    serverId,
    agentId,
    draftConfig: () => undefined,
    observe: () => input.enabled() && input.shown(),
  });
  // The same names keep the same set, so the conversation's links stay as they are.
  const names = computed(() => new Set(catalog.commands().map((command) => command.name)), {
    equals: sameNames,
  });
  const insert = (command: string) => {
    if (!untrack(input.enabled) || command[0] !== "/") return;
    const listed = paneResources.peek<NativeCommand[]>(commandCatalogKey({ serverId, agentId }));
    const name = command.substring(1);
    if (listed?.some((option) => option.name === name)) session.appendCommand(command);
  };
  return computed(() => (input.enabled() ? { names: names(), insert } : null));
}
