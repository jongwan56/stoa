import { text } from "@stoa/agent-core/i18n/text";
import type { PaneModel } from "@stoa/agent-core/pane-model";
import { toErrorMessage } from "@stoa/agent-core/request-error";
import { action } from "@stoa/agent-core/resource";
import { type Child, Show, untrack } from "@stoa/view";
import { Alert } from "@/ui/alert";
import { Button } from "../controls/button";

/**
 * Stands in the Composer's place on an archived agent: says so, and opens its session again. A
 * restore that worked leaves the button off until the Host's update takes the callout away; one
 * that failed says why below it and can be tried again.
 */
export function ArchivedAgentCallout(props: { model: PaneModel; agentId: string }): Child {
  const { model, agentId } = props;
  const restore = action(async () => {
    const client = untrack(model.client);
    if (!client) throw new Error(text("common.errors.daemonClientUnavailable"));
    return client.refreshAgent(agentId);
  });
  let restoring = false;
  const online = () => model.client() !== null;
  const openSession = () => {
    if (!untrack(online) || restoring) return;
    restoring = true;
    void restore(undefined).catch(() => {
      restoring = false;
    });
  };
  const status = () => restore.state().status;
  return (
    <section class="mx-auto flex min-h-[75px] w-full flex-col items-center p-4">
      <div class="flex w-full max-w-(--container-composer) flex-col gap-2">
        <div class="flex items-center justify-center gap-3 rounded-2xl border border-border bg-field px-4 py-3 min-[600px]:px-6 min-[600px]:py-4">
          <span class="text-ui text-muted-foreground">{text("agentPanel.archived.callout")}</span>
          <Button
            variant="secondary"
            disabled={() => !online() || status() === "pending" || status() === "success"}
            onPress={openSession}
          >
            {text("agentPanel.archived.unarchive")}
          </Button>
        </div>
        <Show when={() => status() === "error"}>
          <Alert data-testid="agent-unarchive-error">
            {() => toErrorMessage(restore.state().error)}
          </Alert>
        </Show>
      </div>
    </section>
  );
}
