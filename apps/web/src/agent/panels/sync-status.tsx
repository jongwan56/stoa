import type { ConversationSync } from "@stoa/agent-core/conversation-state";
import { text } from "@stoa/agent-core/i18n/text";
import type { ShownToast } from "@stoa/agent-core/toast";
import { type Accessor, type Child, computed } from "@stoa/view";
import { ToastNotice, ToastStack, type Toasts } from "../shell/toast";

/** The Host's connection status occupies the toast position while the Pane has no messages there. */
export function TimelineSyncStatus(props: {
  sync: Accessor<ConversationSync | null>;
  toasts: Toasts;
}): Child {
  const phase = computed(() => {
    const sync = props.sync();
    if (sync?.status === "reconnecting") return "reconnecting";
    if (sync?.status === "catching_up" && sync.ui === "status") return "updating";
    return null;
  });
  const status = computed<ShownToast | null>(() => {
    const current = phase();
    if (!current) return null;
    return {
      id: current === "reconnecting" ? 1 : 2,
      message: text(`agentPanel.states.${current}`),
      mark: "busy",
      tone: "default",
      visibleMs: null,
      testID: `agent-${current}-toast`,
    };
  });
  return (
    <ToastStack>
      <ToastNotice
        notice={status}
        hidden={() => props.toasts.errors().length > 0 || props.toasts.notice() !== null}
      />
    </ToastStack>
  );
}
