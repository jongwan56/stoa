const parentLabel = "stoa.parent-agent-id";
const parentHostLabel = "stoa.parent-server-id";

function filled(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * The agent that started this one, from the labels it was created with. Its Host is this agent's
 * own (`serverId`) unless a label names another.
 */
export function parentAgentFromLabels(
  labels: Readonly<Record<string, unknown>> | null | undefined,
  serverId: string,
): { agentId: string; serverId: string } | null {
  const agentId = filled(labels?.[parentLabel]);
  if (agentId === undefined) return null;
  return { agentId, serverId: filled(labels?.[parentHostLabel]) ?? serverId };
}
