import { text } from "@stoa/agent-core/i18n/text";
import { type Accessor, computed, untrack } from "@stoa/view/reactive";
import type { StoaDaemonClient } from "./client";
import {
  COMMANDS_FRESH_FOR,
  COMMANDS_KEEP_FOR,
  type CommandDraft,
  commandCatalogKey,
} from "./command-catalog-cache";
import type { PaneModel } from "./pane-model";
import { paneResources } from "./pane-resources";
import { resource } from "./resource";

/** What a draft's commands are listed for: its setup once it has a project and a provider. */
export type DraftForCommands =
  | { status: "ready"; config: CommandDraft }
  | { status: "no-project" | "no-provider" };

type Listing = Awaited<ReturnType<StoaDaemonClient["listCommands"]>>;
/** One of the agent's own commands or skills, as its Host lists it. */
export type NativeCommand = Omit<Listing["commands"][number], "kind"> & { kind?: string };

/** What asks a Host for an agent's commands: the Pane's client, or a stand-in. */
export type CommandLister = {
  listCommands(query: { agentId: string; draftConfig?: CommandDraft }): Promise<Listing>;
};

/** The commands of a session (`agentId`) or of a draft's setup; a Host's refusal throws. */
export async function listNativeCommands({
  client,
  ...query
}: {
  client: CommandLister;
  agentId: string;
  draftConfig?: CommandDraft;
}): Promise<NativeCommand[]> {
  const listing = await client.listCommands(query);
  if (listing.error) throw new Error(listing.error);
  return listing.commands;
}

const noCommands: NativeCommand[] = [];
// A failed discovery tries three more times, one, two and four seconds apart.
const commandsRetry = {
  times: 3,
  wait: (failures: number) => Math.min(5000, 1000 * 2 ** failures),
};

/**
 * The agent's commands for a view, read while `observe` (the Composer's `/` list open in a shown
 * Pane) and loaded while the Pane is connected. Readers of the same agent or draft share one entry,
 * so the Pane's command links and the Composer read the same catalog.
 */
export function readAgentCommands(options: {
  model: PaneModel;
  serverId: string;
  agentId: string;
  draftConfig: Accessor<CommandDraft | undefined>;
  observe: Accessor<boolean>;
}) {
  const { model, serverId, agentId } = options;
  const key = computed(() =>
    commandCatalogKey({ serverId, agentId, draftConfig: options.draftConfig() }),
  );
  const entry = resource<NativeCommand[]>(paneResources, () => ({
    key: key(),
    observe: options.observe(),
    enabled: Boolean(model.client() && (agentId || options.draftConfig())),
    freshFor: COMMANDS_FRESH_FOR,
    keepFor: COMMANDS_KEEP_FOR,
    refreshOnShow: false,
    retry: commandsRetry,
    load() {
      const client = untrack(model.client);
      if (!client) throw new Error(text("common.errors.daemonClientUnavailable"));
      return listNativeCommands({ client, agentId, draftConfig: untrack(options.draftConfig) });
    },
  }));
  return {
    commands: () => entry.data() ?? noCommands,
    loading: () => entry.status() === "pending",
    failed: () => entry.status() === "error" && entry.data() === undefined,
    error: entry.error,
    retry: () => paneResources.reset(untrack(key)),
  };
}
