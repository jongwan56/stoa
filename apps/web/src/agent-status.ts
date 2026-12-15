import type {
  AgentBackgroundTask,
  AgentPaneStatus,
  AgentTurnState,
  Tab,
  Workspace,
} from "./generated/v3-server-message.schema";
import { text } from "./i18n/text";

export type AgentStatusMap = Record<string, AgentPaneStatus>;

export interface VisibleAgentPaneStatus {
  paneId: string;
  state: AgentTurnState;
  read?: boolean;
  handled?: boolean;
  pendingQuestion?: boolean;
  backgroundTasks?: AgentBackgroundTask[];
  completionKey?: string;
}

export interface TabAgentActivity {
  tab: Tab;
  statuses: VisibleAgentPaneStatus[];
}

const STATUS_PRIORITY: Partial<Record<AgentTurnState, number>> = {
  failed: 0,
  running: 1,
  recovering: 2,
  completed: 3,
  interrupted: 4,
};

export function visibleAgentStatus(state: AgentTurnState | null | undefined) {
  return state && STATUS_PRIORITY[state] !== undefined ? state : null;
}

/**
 * A Pane waits on background work that its provider will wake it for once its turn ended or while
 * it shows no outcome. It draws that wait instead of the check, because nothing waits on the
 * user; an unread answer still marks the wait as unread.
 */
export function waitsOnBackground(
  status:
    | {
        state?: AgentTurnState | null;
        read?: boolean;
        backgroundTasks?: readonly AgentBackgroundTask[];
      }
    | null
    | undefined,
) {
  if (!status?.backgroundTasks?.length) return false;
  return status.state === "idle" || status.state === "completed";
}

/** True when a background task is a subagent or workflow rather than a shell command. */
export function isSubagentBackgroundTask(task: Pick<AgentBackgroundTask, "kind">) {
  return task.kind === "local_agent" || task.kind === "local_workflow";
}

/** True when a Pane waiting on background work has a running subagent or workflow. */
export function waitsOnSubagent(
  status:
    | {
        state?: AgentTurnState | null;
        read?: boolean;
        backgroundTasks?: readonly AgentBackgroundTask[];
      }
    | null
    | undefined,
) {
  return (
    waitsOnBackground(status) && Boolean(status?.backgroundTasks?.some(isSubagentBackgroundTask))
  );
}

/** A Pane waiting on background work whose last answer the user has not read yet. */
export function unreadBackgroundWait(
  status:
    | {
        state?: AgentTurnState | null;
        read?: boolean;
        backgroundTasks?: readonly AgentBackgroundTask[];
      }
    | null
    | undefined,
) {
  return waitsOnBackground(status) && status?.state === "completed" && !status.read;
}

/**
 * What a Pane waiting on background work says: the wait, whether its answer is unread, and the
 * first of that work.
 */
export function backgroundStatusText(
  tasks: readonly AgentBackgroundTask[] = [],
  { unread = false }: { unread?: boolean } = {},
) {
  const first = tasks.map((task) => task.description.trim()).find(Boolean);
  if (!first)
    return unread
      ? text("connection.agentStatus.background.unread")
      : text("connection.agentStatus.background.plain");
  if (tasks.length > 1) {
    const values = { task: first, count: tasks.length - 1 };
    return unread
      ? text("connection.agentStatus.background.unreadTasks", values)
      : text("connection.agentStatus.background.tasks", values);
  }
  return unread
    ? text("connection.agentStatus.background.unreadTask", { task: first })
    : text("connection.agentStatus.background.task", { task: first });
}

/** A turn that ended, so the Pane shows its outcome until the next turn starts. */
export function isOutcome(state: AgentTurnState | null | undefined) {
  return state === "completed" || state === "failed" || state === "interrupted";
}

/**
 * An outcome the user is done with draws nothing, like an idle Agent, so the marks left are the
 * ones still in progress. Its status stays for the row's menu and accessible name.
 */
export function quietOutcome(
  status:
    | {
        state?: AgentTurnState | null;
        read?: boolean;
        handled?: boolean;
        backgroundTasks?: readonly AgentBackgroundTask[];
      }
    | null
    | undefined,
) {
  return (
    isOutcome(status?.state) &&
    Boolean(status?.handled && status?.read) &&
    !waitsOnBackground(status)
  );
}

/** The status a Pane shows, or null when it shows none. */
export function visibleAgentPaneStatus(
  paneId: string,
  status: AgentPaneStatus | undefined,
): VisibleAgentPaneStatus | null {
  if (!status) return null;
  const state =
    visibleAgentStatus(status.state) ?? (waitsOnBackground(status) ? status.state : null);
  return state
    ? {
        paneId,
        state,
        read: status.read,
        handled: status.handled,
        pendingQuestion: status.pendingQuestion,
        backgroundTasks: status.backgroundTasks,
        completionKey: status.completionKey ?? undefined,
      }
    : null;
}

export function aggregateAgentStatus(
  paneIds: readonly string[],
  statuses: AgentStatusMap,
): AgentTurnState | null {
  let selected: AgentTurnState | null = null;
  let selectedPriority = Number.POSITIVE_INFINITY;
  for (const paneId of paneIds) {
    const state = visibleAgentStatus(statuses[paneId]?.state);
    if (!state) continue;
    const priority = STATUS_PRIORITY[state] ?? Number.POSITIVE_INFINITY;
    if (priority < selectedPriority) {
      selected = state;
      selectedPriority = priority;
    }
  }
  return selected;
}

export function visibleAgentStatuses(
  paneIds: readonly string[],
  statuses: AgentStatusMap,
): VisibleAgentPaneStatus[] {
  return paneIds.flatMap((paneId) => {
    const status = visibleAgentPaneStatus(paneId, statuses[paneId]);
    return status && !quietOutcome(status) ? [status] : [];
  });
}

export function tabAgentStatuses(tab: Tab, statuses: AgentStatusMap) {
  return visibleAgentStatuses(Object.keys(tab.panes), statuses);
}

export function workspaceAgentActivity(
  workspace: Workspace,
  tabs: Record<string, Tab>,
  statuses: AgentStatusMap,
): TabAgentActivity[] {
  return workspace.tabIds.flatMap((tabId) => {
    const tab = tabs[tabId];
    if (!tab) return [];
    const activity = tabAgentStatuses(tab, statuses);
    return activity.length > 0 ? [{ tab, statuses: activity }] : [];
  });
}

export function tabAgentStatus(tab: Tab, statuses: AgentStatusMap) {
  return aggregateAgentStatus(Object.keys(tab.panes), statuses);
}

export function workspaceAgentStatus(
  workspace: Workspace,
  tabs: Record<string, Tab>,
  statuses: AgentStatusMap,
) {
  return aggregateAgentStatus(
    workspace.tabIds.flatMap((tabId) => Object.keys(tabs[tabId]?.panes ?? {})),
    statuses,
  );
}

export function agentStatusLabel(state: AgentTurnState) {
  switch (state) {
    case "running":
      return text("connection.agentStatus.states.running");
    case "completed":
      return text("connection.agentStatus.states.completed");
    case "failed":
      return text("connection.agentStatus.states.failed");
    case "interrupted":
      return text("connection.agentStatus.states.interrupted");
    case "recovering":
      return text("connection.agentStatus.states.recovering");
    case "idle":
      return text("connection.agentStatus.states.idle");
    case "unavailable":
      return text("connection.agentStatus.states.unavailable");
  }
}

export interface AgentStatusGroup {
  key: string;
  state: AgentTurnState;
  read: boolean;
  pendingQuestion: boolean;
  /** The background work of the group's Panes, when they wait on it. */
  backgroundTasks: AgentBackgroundTask[];
  statuses: VisibleAgentPaneStatus[];
}

/**
 * Panes that would draw the same icon collapse into one counted group, in first-seen order, so a
 * Tab with several finished Agents reads as "✓ 2" instead of repeated checks. Pending questions
 * form one group too; its first Pane is the answer target. Panes waiting on background work split
 * by whether a subagent is running and whether their answer is unread.
 */
export function groupAgentStatuses(statuses: readonly VisibleAgentPaneStatus[]) {
  const groups = new Map<string, AgentStatusGroup>();
  for (const status of statuses) {
    const pendingQuestion = Boolean(status.pendingQuestion);
    const background = !pendingQuestion && waitsOnBackground(status);
    const subagent = background && waitsOnSubagent(status);
    const read = isOutcome(status.state) && Boolean(status.read);
    const key = pendingQuestion
      ? "question"
      : background
        ? `${subagent ? "subagent" : "background"}${unreadBackgroundWait(status) ? ":unread" : ""}`
        : `${status.state}:${read}`;
    const backgroundTasks = background ? (status.backgroundTasks ?? []) : [];
    const group = groups.get(key);
    if (group) {
      group.statuses.push(status);
      group.backgroundTasks.push(...backgroundTasks);
    } else
      groups.set(key, {
        key,
        state: status.state,
        read,
        pendingQuestion,
        backgroundTasks: [...backgroundTasks],
        statuses: [status],
      });
  }
  return [...groups.values()];
}

/** An aggregate completion stays green until every represented completion is read. */
export function completedAgentsRead(paneIds: readonly string[], statuses: AgentStatusMap) {
  const completed = paneIds
    .map((id) => statuses[id])
    .filter((status) => status?.state === "completed");
  return completed.length > 0 && completed.every((status) => status?.read);
}

/**
 * An outcome the user saw that still waits on them: read, not handled, and not waiting on
 * background work that will wake the agent.
 */
export function awaitsHandling(
  status:
    | {
        state?: AgentTurnState | null;
        read?: boolean;
        handled?: boolean;
        backgroundTasks?: readonly AgentBackgroundTask[];
      }
    | null
    | undefined,
) {
  return (
    isOutcome(status?.state) &&
    Boolean(status?.read) &&
    !status?.handled &&
    !waitsOnBackground(status)
  );
}

/** What a failure or an interruption says about the user's part, after its own name. */
export function outcomeStatusText(
  state: AgentTurnState,
  status: { read?: boolean; handled?: boolean },
) {
  if (state === "completed") return completionStatusText(status);
  const label = agentStatusLabel(state);
  if (!status.read)
    return status.handled
      ? text("connection.agentStatus.outcome.unreadHandled", { status: label })
      : text("connection.agentStatus.outcome.unread", { status: label });
  return status.handled
    ? text("connection.agentStatus.outcome.handled", { status: label })
    : text("connection.agentStatus.outcome.awaiting", { status: label });
}

/** What a completion says about the user's part: unseen, waiting on them, or done. */
export function completionStatusText(status: { read?: boolean; handled?: boolean }) {
  if (!status.read)
    return status.handled
      ? text("connection.agentStatus.completion.unreadHandled")
      : text("connection.agentStatus.completion.unread");
  return status.handled
    ? text("connection.agentStatus.completion.handled")
    : text("connection.agentStatus.completion.awaiting");
}

/** Why a Pane needs immediate attention: pending questions and unread results. */
export function attentionKind(
  status:
    | Pick<AgentPaneStatus, "state" | "pendingQuestion" | "handled" | "read" | "backgroundTasks">
    | null
    | undefined,
) {
  if (!status) return null;
  if (status.pendingQuestion && status.state === "running") return "question";
  if (waitsOnBackground(status)) return unreadBackgroundWait(status) ? "background" : null;
  return isOutcome(status.state) && !status.read ? "outcome" : null;
}

/** The event that places this Pane in the progress list and dates its row. */
export function progressActivityAt(status: AgentPaneStatus) {
  if (attentionKind(status) === "question") return status.pendingQuestionSince;
  return status.state === "running" ? status.runningSince : status.completedAt;
}

/** Pending requests oldest first, then unread and other work newest first within each group.
 * Stable sorting keeps layout order for ties and places undated activity last in its group. */
export function agentInProgressPanes(order: readonly string[], statuses: AgentStatusMap): string[] {
  return order
    .flatMap((paneId) => {
      const status = statuses[paneId];
      if (!status) return [];
      const kind = attentionKind(status);
      const at = progressActivityAt(status);
      if (kind === "question") {
        return [{ paneId, rank: 0, time: at ?? Number.NEGATIVE_INFINITY }];
      }
      if (
        !kind &&
        status.state !== "running" &&
        !waitsOnBackground(status) &&
        !awaitsHandling(status)
      )
        return [];
      return [{ paneId, rank: kind ? 1 : 2, time: at == null ? Number.POSITIVE_INFINITY : -at }];
    })
    .sort((a, b) => a.rank - b.rank || (a.time === b.time ? 0 : a.time - b.time))
    .map(({ paneId }) => paneId);
}

const ATTENTION_PRIORITY = { question: 0, outcome: 1, background: 2 };

/**
 * The Panes that need the user now, in shortcut order: pending questions, then
 * unread results, then unread background waits, each oldest first and then in layout order.
 */
export function attentionQueue(order: readonly string[], statuses: AgentStatusMap): string[] {
  const queue = order.flatMap((paneId, layoutIndex) => {
    const status = statuses[paneId];
    if (!status) return [];
    const kind = attentionKind(status);
    if (kind === null) return [];
    const rank = ATTENTION_PRIORITY[kind];
    const time =
      (kind === "question"
        ? status.pendingQuestionSince
        : kind === "outcome"
          ? status.completedAt
          : undefined) ?? Number.NEGATIVE_INFINITY;
    return [{ paneId, rank, time, layoutIndex }];
  });
  queue.sort(
    (a, b) =>
      a.rank - b.rank || (a.time === b.time ? a.layoutIndex - b.layoutIndex : a.time - b.time),
  );
  return queue.map(({ paneId }) => paneId);
}

/** Walks the attention queue, starting after the current Pane. */
export function nextAttentionPane(
  order: readonly string[],
  statuses: AgentStatusMap,
  current: string | null,
) {
  const queue = attentionQueue(order, statuses);
  const next = current === null ? 0 : queue.indexOf(current) + 1;
  return queue[next] ?? queue[0] ?? null;
}
