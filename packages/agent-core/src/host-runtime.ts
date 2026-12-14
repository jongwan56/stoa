import { getServices } from "./services";

/** Asks the Pane of `serverId` for a page of its agent's history. */
export function loadPaneHistory(serverId: string, options: unknown) {
  return getServices(serverId).history(options);
}
