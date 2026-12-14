import { type Child, computed, type MaybeAccessor, read } from "@stoa/view";
import { text } from "@/i18n/text";
import { IconButton } from "@/ui/icon-button";
import { Bell, BellOff } from "@/ui/icons";
import { paneNotificationsHandler, paneNotificationsMuted } from "../agent-notifications";
import type { AgentPaneStatus } from "../generated/v3-server-message.schema";
import { cn } from "../lib/utils";

/**
 * Toggles completion notifications for a Root Agent Pane. Question and approval notifications stay
 * on in either mode.
 */
export function PaneNotificationsButton(props: {
  paneId: MaybeAccessor<string>;
  status: MaybeAccessor<AgentPaneStatus | undefined>;
  onlyWhenMuted?: MaybeAccessor<boolean>;
  class?: string;
}): Child {
  const setNotifications = paneNotificationsHandler();
  const muted = computed(() => paneNotificationsMuted(read(props.status)));
  const shown = computed(() => !read(props.onlyWhenMuted) || muted());
  return () =>
    shown() ? (
      <IconButton
        label={() =>
          muted() ? text("panes.notifications.turnOn") : text("panes.notifications.turnOff")
        }
        tooltip={() =>
          muted() ? text("panes.notifications.mutedHint") : text("panes.notifications.activeHint")
        }
        class={() => cn(props.class, muted() && "pane-notifications-muted")}
        onClick={() => setNotifications(read(props.paneId), muted() ? "all" : "questions")}
      >
        {() => (muted() ? <BellOff /> : <Bell />)}
      </IconButton>
    ) : null;
}
