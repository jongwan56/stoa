import type { AgentReport } from "./pane-snapshot.js";

/** Where an agent sorts in a list by what it needs from the user, most urgent first. */
export type WorkspaceStateBucket = "needs_input" | "failed" | "running" | "attention" | "done";

/** An agent's snapshot fields that place it, and how many permissions it waits on. */
export type AgentStateBucketInput = Pick<
  AgentReport,
  "status" | "requiresAttention" | "attentionReason"
> & {
  pendingPermissionCount?: number;
  backgroundWork?: AgentReport["backgroundWork"] | null;
};

/**
 * An agent waiting on a permission needs input; one whose attention is for an error failed; one
 * with a turn or background work running runs; otherwise it is done, flagged for attention when
 * its finish is unseen.
 */
export function deriveAgentStateBucket(agent: AgentStateBucketInput): WorkspaceStateBucket {
  const { attentionReason: reason, requiresAttention: unseen } = agent;
  if ((agent.pendingPermissionCount ?? 0) > 0 || reason === "permission") return "needs_input";
  if (unseen === true && reason === "error") return "failed";
  if (agent.status === "running" || (agent.backgroundWork?.count ?? 0) > 0) return "running";
  return unseen ? "attention" : "done";
}
