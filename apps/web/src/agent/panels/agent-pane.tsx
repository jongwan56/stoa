import type { ConversationController } from "@stoa/agent-core/controller";
import type { PaneTarget } from "@stoa/agent-core/pane-target";
import { type Accessor, type Child, computed, untrack } from "@stoa/view";
import { AgentConversationPanel } from "@/agent/panels/agent-panel";
import { ProviderSubagentPanel } from "@/agent/panels/provider-subagent-panel";
import { AgentPaneRoot } from "@/agent/shell/pane-root";
import type { Toasts } from "../shell/toast";

/**
 * The panel for one Stoa Agent Pane: the agent's conversation, or a provider subagent of its
 * parent, read-only. Another subagent draws its panel afresh.
 */
export function AgentPane(props: {
  looked?: () => void;
  canRead?: () => boolean;
  unread?: () => boolean;
  controller: ConversationController;
  target: Accessor<PaneTarget>;
  focused: Accessor<boolean>;
  toasts: Toasts;
  /** Show the conversation without its Composer, prompts or fork. */
  readOnly?: boolean;
  /** Whether a choice goes into the agent's own settings; never for a share link's guest. */
  savesSettings?: boolean;
}): Child {
  const panel = computed(() => {
    const target = props.target();
    return target.kind === "provider_subagent"
      ? `subagent:${target.parentAgentId}:${target.subagentId}`
      : "conversation";
  });
  return (
    <AgentPaneRoot
      controller={props.controller}
      target={props.target}
      focused={props.focused}
      toasts={props.toasts}
      readOnly={props.readOnly}
      savesSettings={props.savesSettings}
    >
      {() =>
        panel() === "conversation"
          ? untrack(() => (
              <AgentConversationPanel
                toasts={props.toasts}
                looked={props.looked}
                canRead={props.canRead}
                unread={props.unread}
              />
            ))
          : untrack(() => <ProviderSubagentPanel />)
      }
    </AgentPaneRoot>
  );
}
