import type { Child } from "@stoa/view";
import { ConversationSettings } from "./conversation-settings";

/**
 * Settings > Display and input: the settings of the Agent Panes Stoa embeds, whose text the user can select. The
 * Settings page shows it in its main column; what Stoa owns or does not embed (theme and fonts,
 * language, terminal, Hosts) is set on its other pages.
 */
export function ConversationSettingsPage(): Child {
  return (
    <div data-text-selectable>
      <ConversationSettings />
    </div>
  );
}
