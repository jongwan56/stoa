import { type Child, onCleanup, Show, signal } from "@stoa/view";
import { text } from "@/i18n/text";
import { Alert } from "@/ui/alert";
import { Button } from "@/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from "@/ui/dialog";
import { api } from "../api";
import { onHostKeysChanged } from "../e2e/key-events";
import type { KeyResetView } from "../generated/v3-http-api.schema";
import { messageOf } from "../workspace-shell/error-message";
import { SettingsContentRow, SettingsRow } from "./settings-group";

export function HostKeyReset(props: { daemonId: string }): Child {
  const pending = signal<KeyResetView | null>(null);
  const missing = signal(false);
  const busy = signal(false);
  const confirm = signal(false);
  const error = signal<string | null>(null);
  let active = true;

  async function refresh() {
    try {
      const [reset, keys] = await Promise.all([
        api.pendingKeyReset(props.daemonId),
        api.hostKeyView(props.daemonId),
      ]);
      if (!active) return;
      pending.set(reset);
      missing.set(keys.keysMissing);
      if (!reset) confirm.set(false);
    } catch (reason) {
      if (active) error.set(messageOf(reason));
    }
  }

  async function run(operation: () => Promise<unknown>) {
    if (busy.peek()) return;
    busy.set(true);
    error.set(null);
    try {
      await operation();
      await refresh();
    } catch (reason) {
      error.set(messageOf(reason));
    } finally {
      busy.set(false);
    }
  }

  function decide(approve: boolean) {
    const reset = pending.peek();
    if (reset) void run(() => api.decideKeyReset(reset.resetId, approve));
  }

  void refresh();
  const unsubscribe = onHostKeysChanged((id) => {
    if (!id || id === props.daemonId) void refresh();
  });
  onCleanup(() => {
    active = false;
    unsubscribe();
  });

  return (
    <>
      <Show when={() => missing() || pending() !== null}>
        <SettingsRow
          label={text("hosts.keyReset.label")}
          description={text("hosts.keyReset.description")}
        >
          <Show
            when={pending}
            fallback={
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => void run(() => api.requestKeyReset(props.daemonId))}
              >
                {text("hosts.keyReset.request")}
              </Button>
            }
          >
            <Button variant="outline" onClick={() => confirm.set(true)}>
              {text("hosts.keyReset.review")}
            </Button>
          </Show>
        </SettingsRow>
      </Show>
      <Show when={pending}>
        {(reset) => (
          <AlertDialog open={confirm} onOpenChange={confirm.set}>
            <AlertDialogContent>
              <AlertDialogTitle>{text("hosts.keyReset.title")}</AlertDialogTitle>
              <AlertDialogDescription>
                {() => {
                  // Without a value the `{{command}}` slot stays, to stand where the code goes.
                  const [before, after] = text("hosts.keyReset.confirmDescription", {
                    workspaces: text("hosts.keyReset.workspaces", {
                      count: reset().workspaceCount,
                    }),
                    closedItems: text("hosts.keyReset.closedItems", {
                      count: reset().closedItemCount,
                    }),
                  }).split("{{command}}");
                  return [before, <code class="font-mono text-code">stoa daemon pair</code>, after];
                }}
              </AlertDialogDescription>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={busy} onClick={() => decide(false)}>
                  {text("hosts.keyReset.reject")}
                </AlertDialogCancel>
                <AlertDialogAction
                  variant="destructive"
                  disabled={busy}
                  onClick={() => decide(true)}
                >
                  {text("hosts.keyReset.approve")}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        )}
      </Show>
      <Show when={error}>
        <SettingsContentRow>
          <Alert>{error}</Alert>
        </SettingsContentRow>
      </Show>
    </>
  );
}
