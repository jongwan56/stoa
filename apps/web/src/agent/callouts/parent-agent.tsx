import { text } from "@stoa/agent-core/i18n/text";
import { openPaneTarget } from "@stoa/agent-core/navigation";
import { agentDescriptor } from "@stoa/agent-core/pane-descriptor";
import type { PaneModel } from "@stoa/agent-core/pane-model";
import { type Child, computed, untrack } from "@stoa/view";
import { CornerUpLeft } from "@/ui/icons";
import { Button } from "../controls/button";
import { StatusIcon } from "../display/status-icon";
import { HostProviderMark } from "../icons/provider-icon";

const ICON_SIZE = 16;

/** Stands in the composer's place on a subagent shown without one: which agent started it, with
 * its state, and the way back to it. */
export function ParentAgentCallout(props: {
  model: PaneModel;
  serverId: string;
  parentAgentId: string;
}): Child {
  const { serverId, parentAgentId } = props;
  const target = { kind: "agent", agentId: parentAgentId } as const;
  const descriptor = agentDescriptor(props.model, () => parentAgentId);
  const state = computed(() => descriptor().state);
  const provider = computed(() => descriptor().provider);
  return (
    // The composer's rail, so the callout sits where the composer would.
    <div class="flex min-h-[75px] w-full flex-col items-center px-4 pb-4">
      <div
        data-testid="parent-agent-callout"
        class="flex w-full max-w-(--container-composer) flex-row items-center gap-3 rounded-2xl border border-border bg-field p-3 min-[600px]:pr-4"
      >
        {() => {
          const bucket = state();
          const mark = provider();
          return untrack(() => (
            <StatusIcon state={bucket} size={ICON_SIZE} backdrop="field">
              <span class="flex text-foreground">
                <HostProviderMark
                  provider={mark}
                  serverId={serverId}
                  size={ICON_SIZE}
                  color="currentColor"
                />
              </span>
            </StatusIcon>
          ));
        }}
        {/* The name gives way before the button does, so the button never wraps or leaves. */}
        <span class="min-w-0 flex-1 truncate text-ui font-medium text-foreground">
          {() => descriptor().label ?? text("subagents.parent.parentAgent")}
        </span>
        <Button
          variant="secondary"
          leftIcon={(size) => <CornerUpLeft size={size} color="currentColor" />}
          testID="parent-agent-callout-open"
          onPress={() => openPaneTarget({ serverId, target })}
        >
          {text("subagents.parent.openParent")}
        </Button>
      </div>
    </div>
  );
}
