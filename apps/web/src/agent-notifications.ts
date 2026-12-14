import { createContext, readContext } from "@stoa/view";
import type { AgentNotificationMode } from "./generated/v3-http-api.schema";
import type { AgentPaneStatus } from "./generated/v3-server-message.schema";

/**
 * Sets which notifications a Root Agent Pane delivers to Desktop and Android devices.
 * `"all"` delivers every attention event; `"questions"` delivers only permission and question
 * requests while keeping completion, new-response and error notifications quiet.
 */
export type SetPaneNotifications = (paneId: string, notifications: AgentNotificationMode) => void;

export const PaneNotificationsContext = createContext<SetPaneNotifications>(
  () => {},
  "pane-notifications",
);

/** The shell's way to change a Root Agent Pane's notification delivery mode, for views. */
export function paneNotificationsHandler(): SetPaneNotifications {
  return readContext(PaneNotificationsContext);
}

/** Whether a Root Agent Pane keeps non-question notifications quiet. */
export function paneNotificationsMuted(
  status: Pick<AgentPaneStatus, "notifications"> | null | undefined,
) {
  return status?.notifications === "questions";
}

function withNotifications(
  paneId: string,
  current: AgentPaneStatus | undefined,
  notifications: AgentNotificationMode,
): AgentPaneStatus {
  return current
    ? { ...current, notifications }
    : {
        paneId,
        state: "idle",
        pendingQuestion: false,
        read: false,
        notifications,
      };
}

/**
 * Applies `notifications` to the Pane's status at once and settles it with `send`: its answer, or
 * the previous notification mode when it fails. A concurrent change to the Pane's turn state is
 * preserved on both settlement and rollback, and an outdated response after a newer toggle is
 * ignored.
 */
export function setPaneNotifications({
  paneId,
  notifications,
  current,
  apply,
  send,
}: {
  paneId: string;
  notifications: AgentNotificationMode;
  current: (paneId: string) => AgentPaneStatus | undefined;
  apply: (status: AgentPaneStatus) => void;
  send?: (paneId: string, notifications: AgentNotificationMode) => Promise<AgentPaneStatus>;
}) {
  const previousMode: AgentNotificationMode = current(paneId)?.notifications ?? "all";
  const optimistic = withNotifications(paneId, current(paneId), notifications);
  apply(optimistic);
  void send?.(paneId, notifications).then(
    (status) => {
      const latest = current(paneId);
      const settled: AgentNotificationMode = status.notifications ?? "all";
      if (latest === optimistic) {
        apply(status);
      } else if (
        (latest?.notifications ?? "all") === notifications &&
        (latest?.notifications ?? "all") !== settled
      ) {
        apply(withNotifications(paneId, latest, settled));
      }
    },
    () => {
      const latest = current(paneId);
      if ((latest?.notifications ?? "all") === notifications) {
        apply(withNotifications(paneId, latest, previousMode));
      }
    },
  );
}
