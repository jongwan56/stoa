import { type Accessor, computed, createContext, readContext } from "@stoa/view";
import type { HostAgent, HostAgentInventory } from "./generated/v3-http-api.schema";

export interface HostAgentsState {
  /** The agents each Host last reported, by Daemon. */
  inventories: Readonly<Record<string, HostAgentInventory>>;
  /** Agent names by Host provider ID, for any Pane whatever its Host. */
  labels: ReadonlyMap<string, string>;
}

export function hostAgentsState(
  inventories: Readonly<Record<string, HostAgentInventory>>,
): HostAgentsState {
  const labels = new Map<string, string>();
  for (const daemonId of Object.keys(inventories).sort())
    for (const agent of inventories[daemonId]?.agents ?? [])
      if (!labels.has(agent.id)) labels.set(agent.id, agent.label);
  return { inventories, labels };
}

const noHostAgents = hostAgentsState({});

/** The agents the Hosts report, as the shell last received them. */
export const HostAgentsContext = createContext<Accessor<HostAgentsState>>(
  () => noHostAgents,
  "host-agents",
);

export function hostAgents(): Accessor<HostAgentsState> {
  return readContext(HostAgentsContext);
}

/** Agent names by Host provider ID. */
export function agentLabels(): Accessor<ReadonlyMap<string, string>> {
  const state = hostAgents();
  return () => state().labels;
}

/** The agents a new Pane on the Host can start, installed and turned on, in the Host's order;
 * `undefined` until the Host reports them. */
export function launchableAgents(
  daemonId: Accessor<string | undefined>,
): Accessor<HostAgent[] | undefined> {
  const state = hostAgents();
  const inventory = computed(() => state().inventories[daemonId() ?? ""]);
  return computed(() => inventory()?.agents.filter((agent) => agent.enabled && agent.available));
}
