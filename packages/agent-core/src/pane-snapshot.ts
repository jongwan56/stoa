import type { LiveTurn } from "@stoa/agent-core/live-turn";
import { parentAgentFromLabels } from "@stoa/agent-protocol/agent-labels";
import type {
  AgentMode,
  AgentPermissionRequest,
  AgentPersistenceHandle,
  AgentTurnRetry,
  AgentTurnStatus,
  AgentUsageWarning,
  AgentWarning,
  JsonValue,
} from "@stoa/agent-protocol/agent-types";
import type { AgentReport, ProjectPlacementPayload } from "@stoa/agent-protocol/pane-wire";

/** Fields the Pane keeps exactly as its Host reported them. */
const reportedAsIs = [
  "id",
  "provider",
  "cwd",
  "workspaceId",
  "status",
  "capabilities",
  "backgroundWork",
  "options",
  "controls",
  "usageScopeKey",
  "lastUsage",
  "runtimeInfo",
  "currentModeId",
  "labels",
  "metadata",
] as const satisfies readonly (keyof AgentReport)[];

type Reported = Pick<AgentReport, (typeof reportedAsIs)[number]>;

/** What the Pane knows about its agent: the Host's last report, its times as dates. */
export interface Agent extends Omit<Reported, "labels" | "metadata">, Filled {
  /** The Pane's connection, `stoa:<Pane view id>`. */
  serverId: string;
  /** The turn running, if any, as the Host and the Pane's own events tell it. */
  turn: LiveTurn;
  /** A failed request the open turn will retry. */
  turnRetry?: AgentTurnRetry | null;
  /** What the open turn waits on, in the agent's own words. */
  turnStatus?: AgentTurnStatus | null;
  createdAt: Date;
  updatedAt: Date;
  lastActivityAt: Date;
  lastUserMessageAt: Date | null;
  attentionTimestamp?: Date | null;
  archivedAt?: Date | null;
  /** Background agents stay out of tabs, the subagent track and agent lists; they open by id. */
  background?: boolean;
  /** The agent that started this one, when both are on the same connection. */
  parentAgentId: string | null;
  labels: Record<string, string>;
  metadata?: Record<string, JsonValue>;
  /** Where a draft placed the agent, which the draft's Pane keeps after the agent starts. */
  projectPlacement?: ProjectPlacementPayload | null;
}

/** The key of a question or approval the agent waits on, unique among the Pane's requests. */
export const promptKey = (paneId: string, { id }: AgentPermissionRequest) => `${paneId}:${id}`;

/** What a Host leaves out of a report reads as these. */
const whenAbsent = {
  usageWarning: null as AgentUsageWarning | null,
  warnings: [] as AgentWarning[],
  availableModes: [] as AgentMode[],
  pendingPermissions: [] as AgentPermissionRequest[],
  persistence: null as AgentPersistenceHandle | null,
  lastError: null as string | null,
  title: null as string | null,
  model: null as string | null,
  thinkingOptionId: null as string | null,
  requiresAttention: false,
  attentionReason: null as "finished" | "response" | "error" | "permission" | null,
};

/** The fields `whenAbsent` fills, as the Pane keeps them. */
type Filled = typeof whenAbsent;

function withDefaults(payload: AgentReport): Filled {
  const values: Record<string, unknown> = { ...whenAbsent };
  for (const key of Object.keys(whenAbsent) as (keyof Filled)[]) {
    const reported = payload[key];
    if (reported !== null && reported !== undefined) values[key] = reported;
  }
  return values as Filled;
}

const asDate = (value: string | null | undefined) => (value ? new Date(value) : null);

/** The Pane's agent from a Host's report of it, on the connection `serverId`. */
export function agentFromReport(payload: AgentReport, serverId: string): Agent {
  const reported = Object.fromEntries(reportedAsIs.map((key) => [key, payload[key]])) as Reported;
  const running = payload.activeTurn;
  const current = running ? { turnId: running.turnId, startedAt: asDate(running.startedAt) } : null;
  const updated = new Date(payload.updatedAt);
  // A parent on another connection is not one this Pane can open.
  const parent = parentAgentFromLabels(payload.labels, serverId);
  return {
    ...reported,
    ...withDefaults(payload),
    serverId,
    turn: { current, stopRequest: null },
    turnRetry: running?.retry ?? null,
    turnStatus: running?.status ?? null,
    createdAt: new Date(payload.createdAt),
    updatedAt: updated,
    lastActivityAt: updated,
    lastUserMessageAt: asDate(payload.lastUserMessageAt),
    attentionTimestamp: asDate(payload.attentionTimestamp),
    archivedAt: asDate(payload.archivedAt),
    background: payload.background === true,
    parentAgentId: parent?.serverId === serverId ? parent.agentId : null,
  };
}
