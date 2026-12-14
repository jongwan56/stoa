import { setExternalUrlOpener } from "@stoa/agent-core/external-link";
import { livePaneModels } from "@stoa/agent-core/pane-model";
import { paneResources } from "@stoa/agent-core/pane-resources";
import { openAgentExternalUrl } from "@/host-preview";
import { registerInventory, registerInventorySize, serializedSize } from "@/memory-inventory";

// What the Agent Panes hold, for the memory inventory: the mounted Panes' models, the rows they
// keep, and the resource cache the Panes share.
function streamItems(): unknown[][] {
  return [...livePaneModels()].flatMap((model) => model.heldRows());
}
registerInventory("agent.sessions", () => [...livePaneModels()].length);
registerInventory("agent.items", () => streamItems().reduce((sum, items) => sum + items.length, 0));
registerInventorySize("agent.items.bytes", () =>
  streamItems().reduce((sum, items) => sum + serializedSize(items), 0),
);
registerInventory("query.entries", () => paneResources.size);
registerInventorySize("query.bytes", () =>
  paneResources.values().reduce<number>((sum, data) => sum + serializedSize(data), 0),
);

// Aged values being read load again when the page is shown again or the network returns.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") paneResources.refreshOnReturn("shown");
});
window.addEventListener("online", () => paneResources.refreshOnReturn("reconnected"));

/**
 * Gives the Agent core what only the Web app has: the native shell's external link opening. The
 * Pane root installs it before a Pane draws.
 */
export function installCoreCapabilities() {
  setExternalUrlOpener((url, context) =>
    openAgentExternalUrl(url, context?.serverId, context?.target),
  );
}
