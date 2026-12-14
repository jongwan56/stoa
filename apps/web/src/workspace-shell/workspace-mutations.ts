import { type Accessor, effect, onCleanup, signal, untrack } from "@stoa/view";
import type { MutationActivity } from "@/ui/app-context";
import { api } from "../api";
import type { FocusTarget } from "../focus-target";
import type { MutationCommand, MutationRequest } from "../generated/v3-mutation.schema";
import { onHostReady } from "../host-operations";
import type { Projection } from "../model";
import { MutationCoordinator, mutationKey, mutationScopes } from "../mutation-coordinator";
import { MUTATION_OUTBOX_KEY, pendingMutations } from "../mutation-outbox";
import type { ProjectionSync } from "../projection-sync";
import type { ConnectionState } from "../use-projection";
import { messageOf } from "./error-message";
import type { CloseCommand } from "./workspace-commands";

/** Where the shell's mutations go: the Server unless the page answers them itself. */
export type MutationServer = Pick<typeof api, "mutate" | "mutationResult">;

export type Mutate = (
  command: MutationCommand,
  preconditions?: MutationRequest["preconditions"],
  throwOnFailure?: boolean,
  onApplied?: (mutationId: string) => void,
  validateBeforeSend?: (state: Projection) => void,
) => Promise<void>;

/** The shell's mutations: one coordinator per window, the activity Panes read (reactive in views
 * through its version), the floating error, close preparations, and the
 * replay of the outbox while the control connection is online. Creating a Pane records it through
 * the given setter, so the shell can focus it once it exists. */
export function workspaceMutations({
  sync,
  connect,
  connection,
  setPendingFocusTarget,
  server = api,
}: {
  sync: ProjectionSync;
  connect: boolean;
  connection: Accessor<ConnectionState>;
  setPendingFocusTarget: (
    change: FocusTarget | null | ((current: FocusTarget | null) => FocusTarget | null),
  ) => void;
  server?: MutationServer;
}) {
  const mutationVersion = signal(0);
  const mutationError = signal<string | null>(null);
  const mutations = new MutationCoordinator({
    sync,
    send: server.mutate,
    lookup: server.mutationResult,
    changed: () => mutationVersion.update((value) => value + 1),
    replayFailed: (reason) => mutationError.set(messageOf(reason)),
  });
  const preparing = new Map<string, string[]>();
  function reserveClose(command: CloseCommand) {
    const key = mutationKey(command);
    if (preparing.has(key) || mutations.pending(command)) return;
    preparing.set(key, mutationScopes(command));
    mutationVersion.update((value) => value + 1);
    return () => {
      preparing.delete(key);
      mutationVersion.update((value) => value + 1);
    };
  }
  const mutationActivity: MutationActivity = {
    busy: (scope: string) => {
      mutationVersion();
      return (
        mutations.busy(scope) || [...preparing.values()].some((scopes) => scopes.includes(scope))
      );
    },
    pending: (command: MutationCommand) => {
      mutationVersion();
      return mutations.pending(command) || preparing.has(mutationKey(command));
    },
    reload: sync.refresh,
    ensurePane: sync.ensurePane,
    hasAgentPane: (paneId: string) => {
      const current = sync.get();
      return Boolean(
        current &&
          Object.values(current.tabs).some((tab) => {
            const type = tab.panes[paneId]?.content.type;
            return type === "rootAgent" || type === "subagentProjection";
          }),
      );
    },
    version: mutationVersion,
  };
  const mutate: Mutate = async (
    command,
    preconditions = [],
    throwOnFailure = false,
    onApplied,
    validateBeforeSend,
  ) => {
    mutationError.set(null);
    command = mutations.canonical(command);

    const createdPane =
      command.type === "tabSplitPane" || command.type === "tabReplaceRootAgentWithDraft"
        ? command.newPaneId
        : command.type === "tabOpenWorkPane" ||
            command.type === "tabCreate" ||
            command.type === "workspaceCreate"
          ? command.paneId
          : null;
    const clearFailedFocus = () => {
      if (createdPane)
        setPendingFocusTarget((target) => (target?.paneId === createdPane ? null : target));
    };
    try {
      if (createdPane) setPendingFocusTarget({ paneId: createdPane });
      const mutationId = await mutations.run(command, preconditions, validateBeforeSend);
      if (mutationId) onApplied?.(mutationId);
    } catch (reason) {
      clearFailedFocus();
      mutationError.set(messageOf(reason));
      if (throwOnFailure) throw reason;
    }
  };
  // The outbox goes when the connection comes online, when a Host's keys become ready (a
  // mutation for that Host waits for them), after any delivery that reached the Server, and when
  // a busy Server said to come back; never on a clock.
  const replay = () => {
    if (!connect || untrack(connection) !== "online" || !pendingMutations().length) return;
    mutations.replay().catch((reason) => mutationError.set(messageOf(reason)));
  };
  effect(() => {
    if (connection() === "online") replay();
  });
  onCleanup(onHostReady(replay));
  // Another window that a busy Server held a delivery back in may close before it goes; this one
  // takes the wait over.
  const outboxChanged = (event: StorageEvent) => {
    if (event.key === MUTATION_OUTBOX_KEY) mutations.replayWhenDeferredEnds();
  };
  window.addEventListener("storage", outboxChanged);
  onCleanup(() => window.removeEventListener("storage", outboxChanged));
  return {
    mutations,
    mutationActivity,
    reserveClose,
    mutate,
    mutationError: mutationError as Accessor<string | null>,
    setMutationError: (message: string | null) => mutationError.set(message),
  };
}
