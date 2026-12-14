import { type Child, computed, type MaybeAccessor, read } from "@stoa/view";
import { text } from "@/i18n/text";
import { IconButton } from "@/ui/icon-button";
import { CircleCheck } from "@/ui/icons";
import { canSetOutcomeHandled, outcomeHandler } from "../agent-outcome";
import { waitsOnBackground } from "../agent-status";
import { shortcutLabel, shortcutNames } from "../app-shortcuts";
import type { AgentPaneStatus } from "../generated/v3-server-message.schema";

/** Marks the completion an Agent Pane shows handled, while it still waits on the user. */
export function HandleOutcomeButton(props: {
  paneId: MaybeAccessor<string>;
  status: MaybeAccessor<AgentPaneStatus | undefined>;
  class?: string;
}): Child {
  const label = text("general.action.markHandled");
  const setHandled = outcomeHandler();
  const shown = computed(() => {
    const status = read(props.status);
    return canSetOutcomeHandled(status) && !status?.handled && !waitsOnBackground(status);
  });
  return () =>
    shown() ? (
      <IconButton
        label={label}
        tooltip={`${label} (${shortcutLabel("handleAndNext")} · ${shortcutNames.handleAndNext})`}
        class={props.class}
        onClick={() => setHandled(read(props.paneId), true)}
      >
        <CircleCheck />
      </IconButton>
    ) : null;
}
