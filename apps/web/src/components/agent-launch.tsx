/**
 * What a Pane shows while the agent a command typed in its Terminal starts: Stoa's in-progress
 * Pane state with the agent's mark and its directory, until the Pane becomes that agent.
 */
import { type Child, computed } from "@stoa/view";
import { text } from "@/i18n/text";
import type { IconProps } from "@/ui/icon";
import { agentLabels } from "../host-agents";
import { agentProviderLabel } from "../pane-kind";
import { PaneStateView } from "../workspace-shell/pane-state";
import { PaneKindIcon } from "./workspace-tree";

export function AgentLaunch(props: { provider: string; cwd: string }): Child {
  const labels = agentLabels();
  const title = computed(() =>
    text("connection.launching", { agent: agentProviderLabel(props.provider, labels()) }),
  );
  const mark = (icon: IconProps) => (
    <PaneKindIcon
      kind="agent"
      provider={props.provider}
      class={typeof icon.class === "string" ? icon.class : undefined}
    />
  );
  return (
    <div class="relative flex min-h-0 flex-1">
      <PaneStateView
        agent
        tone="progress"
        icon={mark}
        title={title}
        description={props.cwd}
        role="status"
        aria-label={title}
      />
    </div>
  );
}
