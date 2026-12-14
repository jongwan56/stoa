import { createContext, readContext } from "@stoa/view";
import { isOutcome } from "./agent-status";
import type { AgentPaneStatus } from "./generated/v3-server-message.schema";

/**
 * Marks the finished, failed or interrupted turn an Agent Pane shows as handled, or takes that
 * back. Handling reads it too. The status shows the change at once; the Server's answer or an error
 * settles it.
 */
export type SetOutcomeHandled = (paneId: string, handled: boolean) => void;

/** Marks the finished, failed or interrupted turn an Agent Pane shows as read or unread. */
export type SetOutcomeRead = (paneId: string, read: boolean) => void;

export const AgentOutcomeContext = createContext<SetOutcomeHandled>(() => {}, "agent-outcome");

/** The shell's way to mark a Pane's outcome handled, for views. */
export function outcomeHandler(): SetOutcomeHandled {
  return readContext(AgentOutcomeContext);
}

/** Whether a Pane shows an outcome the user can mark handled or take back. */
export function canSetOutcomeHandled(
  status: Pick<AgentPaneStatus, "state" | "completionKey"> | null | undefined,
) {
  return isOutcome(status?.state) && Boolean(status?.completionKey);
}

/** Whether a Pane shows an outcome the user can mark read or unread. */
export function canSetOutcomeRead(
  status: Pick<AgentPaneStatus, "state" | "completionKey"> | null | undefined,
) {
  return isOutcome(status?.state) && Boolean(status?.completionKey);
}

function notifyAgentRead(paneId: string, read: boolean) {
  if (typeof window !== "undefined")
    window.dispatchEvent(new CustomEvent("stoa-agent-read", { detail: { paneId, read } }));
}

/**
 * Applies `handled` to the Pane's status at once and settles it with `send`: its answer, or the
 * status from before when it fails. A status that moved on to another completion meanwhile is
 * left alone.
 */
export function setOutcomeHandled({
  paneId,
  handled,
  current,
  apply,
  send,
}: {
  paneId: string;
  handled: boolean;
  current: (paneId: string) => AgentPaneStatus | undefined;
  apply: (status: AgentPaneStatus) => void;
  send?: (paneId: string, completionKey: string, handled: boolean) => Promise<AgentPaneStatus>;
}) {
  const before = current(paneId);
  if (!before || !canSetOutcomeHandled(before) || !before.completionKey) return;
  const key = before.completionKey;
  const settle = (status: AgentPaneStatus) => {
    if (current(paneId)?.completionKey === key) apply(status);
  };
  settle({
    ...before,
    handled,
    read: before.read || handled,
    ...(handled ? { notificationCursor: null } : {}),
  });
  if (handled) notifyAgentRead(paneId, true);
  void send?.(paneId, key, handled).then(settle, () => settle(before));
}

/**
 * Applies `read` to the Pane's status at once and settles it with `send`: its answer, or the status
 * from before when it fails. Marking unread also clears `handled`; a status that moved on to
 * another completion meanwhile is left alone.
 */
export function setOutcomeRead({
  paneId,
  read,
  current,
  apply,
  send,
}: {
  paneId: string;
  read: boolean;
  current: (paneId: string) => AgentPaneStatus | undefined;
  apply: (status: AgentPaneStatus) => void;
  send?: (paneId: string, completionKey: string, read: boolean) => Promise<AgentPaneStatus>;
}) {
  const before = current(paneId);
  if (!before || !canSetOutcomeRead(before) || !before.completionKey) return;
  const key = before.completionKey;
  const settle = (status: AgentPaneStatus) => {
    if (current(paneId)?.completionKey === key) apply(status);
  };
  settle(
    read
      ? { ...before, read: true, notificationCursor: null }
      : { ...before, read: false, handled: false },
  );
  notifyAgentRead(paneId, read);
  void send?.(paneId, key, read).then(settle, () => settle(before));
}
