import type { Pane } from "../generated/v3-server-message.schema";
import { agentProviderLabel, paneKindLabel } from "../pane-kind";

export function defaultWorkspaceName(forked: boolean, position: number): string {
  return forked ? "Fork" : `Workspace ${position + 1}`;
}

/** The stable names used by the Daemon when no stored name is present. */
export function defaultTabName(forked: boolean, first: Pane | undefined): string {
  if (forked) return "Fork";
  if (!first || first.content.type === "terminal") return "Terminal";
  if (first.content.type === "subagentProjection") return "Subagent";
  if (first.content.type === "rootAgent")
    return agentProviderLabel(first.content.provider, new Map()) || "Agent";
  return paneKindLabel(first, new Map());
}
