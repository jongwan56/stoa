import { ConversationController } from "@stoa/agent-core/controller";
import { explorerLocation } from "@stoa/agent-core/host-file-location";
import { toErrorMessage } from "@stoa/agent-core/request-error";
import type { WorkScreenTarget } from "@stoa/agent-core/services";
import { type Child, computed, onCleanup, Show } from "@stoa/view";
import { WorkScreen } from "@/agent/panels/work-screen";
import { createToasts } from "@/agent/shell/toast";
import { text } from "@/i18n/text";
import { Alert } from "@/ui/alert";
import { AgentPaneConnection } from "../agent-pane-connection";
import { AgentSurface } from "./agent-surface";
import type { ConnectSocket, ShareSurface } from "./share-page";

/** The shared conversation, or a guest's file view, inside a share link's page. */
export function SharedAgent(props: { surface: ShareSurface }): Child {
  const { surface } = props;
  if (surface.kind === "work")
    return (
      <GuestWorkSurface
        paneId={surface.paneId}
        provider={surface.provider}
        cwd={surface.cwd}
        target={surface.target}
        connectSocket={surface.connectSocket}
        onOpen={surface.onOpen}
      />
    );
  return (
    <AgentSurface
      paneId={surface.paneId}
      provider={surface.provider}
      subagentId={surface.subagentId}
      readOnly={surface.readOnly}
      guest={surface.guest}
      onTitleChange={surface.onTitle}
      connectSocket={surface.connectSocket}
      onOpenWorkScreen={surface.onOpenWorkScreen}
      onConnectionChange={surface.onConnectionChange}
    />
  );
}

/**
 * A file or file tree of the shared conversation's Host, which a write guest opens in a tab of
 * its own. Its requests go through the shared conversation, as the agent's own file links do.
 */
function GuestWorkSurface(props: {
  paneId: string;
  provider: string;
  cwd: string;
  target: WorkScreenTarget;
  connectSocket: ConnectSocket;
  onOpen: (target: WorkScreenTarget, cwd: string) => Promise<void>;
}): Child {
  const { paneId, provider, cwd, target, connectSocket } = props;
  const controller = new ConversationController(paneId, provider);
  const { model } = controller;
  // The channel's errors and the screen's own share one place, as the Host's next snapshot
  // clears both.
  const connected = computed(() => model.link().open);
  const error = computed(() => model.link().error);
  const notify = (cause: unknown) => model.setLink({ error: toErrorMessage(cause) });
  const connection = new AgentPaneConnection({
    paneId,
    provider,
    conversation: controller,
    connectSocket,
    reportsRequests: false,
    notify,
    opened: () => {},
  });
  controller.connect({
    call: (method, args) => connection.call(method, args),
    uploadFile: () => Promise.reject(new Error(text("shares.guest.uploadUnavailable"))),
    openSubagent: () => Promise.reject(new Error(text("shares.guest.subagentUnavailable"))),
    attachmentUrl: (id) => connection.attachmentUrl(id),
    openScreen: (next) => props.onOpen(next, cwd),
    openFile: (path, options) => {
      if (options?.directory) {
        const destination = explorerLocation(cwd, path);
        const target: WorkScreenTarget = destination.path
          ? { kind: "files", path: destination.path }
          : { kind: "files" };
        void props.onOpen(target, destination.cwd).catch(notify);
        return;
      }
      void props.onOpen({ kind: "file", path, ...options }, cwd).catch(notify);
    },
    notify,
  });
  controller.setCwd(cwd);
  // The channel closes first, then the controller goes.
  onCleanup(() => controller.dispose());
  connection.start();
  onCleanup(() => connection.close());
  const toasts = createToasts();
  return (
    <div class="flex min-h-0 min-w-0 flex-1 flex-col bg-surface">
      <Show when={error}>
        <div class="flex shrink-0 px-[var(--spacing-content-gutter)] pt-2 @max-[520px]:px-[var(--spacing-compact-gutter)]">
          <Alert class="mx-auto w-full max-w-[var(--container-composer)]">{error}</Alert>
        </div>
      </Show>
      <Show
        when={connected}
        fallback={
          <div role="status" class="m-auto p-4">
            {text("shares.guest.connecting")}
          </div>
        }
      >
        <WorkScreen controller={controller} cwd={cwd} target={() => target} toasts={toasts} />
      </Show>
    </div>
  );
}

/** Whether two surfaces draw the same thing; a page check that changes nothing keeps it. */
export function sameSharedSurface(a: ShareSurface | null, b: ShareSurface | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind || a.element !== b.element) return false;
  if (a.paneId !== b.paneId || a.provider !== b.provider) return false;
  if (a.kind === "work" && b.kind === "work")
    return a.cwd === b.cwd && JSON.stringify(a.target) === JSON.stringify(b.target);
  return (
    a.kind === "conversation" &&
    b.kind === "conversation" &&
    a.subagentId === b.subagentId &&
    a.readOnly === b.readOnly
  );
}
