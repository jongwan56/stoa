import { text } from "@/i18n/text";
import { ApiError, type MutationReceipt } from "./api";
import type {
  AggregateRef,
  MutationCommand,
  MutationRequest,
} from "./generated/v3-mutation.schema";
import { mutationHost } from "./host-operations";
import { clientId, uuidV7 } from "./ids";
import type { Projection } from "./model";
import {
  deferMutation,
  forgetMutation,
  type PendingMutation,
  pendingMutations,
  releaseMutation,
  rememberMutation,
} from "./mutation-outbox";
import type { ProjectionSync } from "./projection-sync";
import { reloadRequired, requireCompatibleServer, WebReloadRequired } from "./protocol-guard";
import { recordTelemetry, trackProjectionSequence } from "./telemetry";

export function mutationKey(command: MutationCommand) {
  const value = { ...command };
  // Generated destination IDs identify delivery, not another click on the same action.
  for (const key of command.type === "workspaceCreate"
    ? ["workspaceId", "tabId", "paneId"]
    : command.type === "tabCreate"
      ? ["tabId", "paneId"]
      : command.type === "tabOpenWorkPane"
        ? ["paneId", "newWorkspaceId", "newTabId"]
        : command.type === "tabSplitPane" || command.type === "tabReplaceRootAgentWithDraft"
          ? ["newPaneId"]
          : command.type === "tabMoveToNewWorkspace"
            ? ["newWorkspaceId"]
            : [])
    delete value[key];
  return JSON.stringify(
    Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))),
  );
}
const scopeKeys = {
  tabId: "tab",
  sourceTabId: "tab",
  targetTabId: "tab",
  workspaceId: "workspace",
  targetWorkspaceId: "workspace",
  daemonId: "daemon",
} as const;
export function mutationScopes(command: MutationCommand): string[] {
  const scopes: string[] = [];
  for (const [key, scope] of Object.entries(scopeKeys)) {
    const id = (command as Partial<Record<string, unknown>>)[key];
    if (typeof id === "string") scopes.push(`${scope}:${id}`);
  }
  // A moved Tab can leave its Workspace empty, which deletes it, or start a new one.
  if (
    command.type === "workspaceCreate" ||
    command.type === "workspaceReorder" ||
    command.type === "tabMoveToWorkspace" ||
    command.type === "tabMoveToNewWorkspace"
  )
    scopes.push("workspaceIndex");
  return scopes;
}
function revision(state: Projection, aggregate: AggregateRef) {
  switch (aggregate.type) {
    case "workspaceIndex":
      return state.workspaceIndex.revision;
    case "tab":
      return state.tabs[aggregate.id]?.revision;
    case "workspace":
      return state.workspaces[aggregate.id]?.revision;
    case "daemon":
      return state.daemons[aggregate.id]?.revision;
  }
}
function satisfied(command: MutationCommand, state: Projection) {
  switch (command.type) {
    case "tabClosePane":
      return !state.tabs[command.tabId]?.panes[command.paneId];
    case "tabDelete":
      return !state.tabs[command.tabId];
    case "workspaceDelete":
      return !state.workspaces[command.workspaceId];
    default:
      return false;
  }
}
/** Only ID-based additive/deletion intents can be rebased automatically. Never overwrite a
 * newer layout, setting, name or reorder using an old absolute value. */
function rebasable(command: MutationCommand, state: Projection) {
  switch (command.type) {
    case "workspaceCreate":
      return true;
    case "tabCreate":
      return Boolean(state.workspaces[command.workspaceId]);
    case "tabOpenWorkPane":
      return Boolean(
        state.tabs[command.tabId]?.panes[command.besidePaneId] &&
          Object.values(state.tabs).some((tab) => tab.panes[command.sourcePaneId]),
      );
    case "tabSplitPane":
    case "tabReplaceRootAgentWithDraft":
      return Boolean(state.tabs[command.tabId]?.panes[command.paneId]);
    case "tabClosePane":
    case "tabDelete":
    case "workspaceDelete":
      return true;
    default:
      return false;
  }
}
function refreshPreconditions(request: MutationRequest, state: Projection): MutationRequest {
  return {
    ...request,
    preconditions: request.preconditions?.map((condition) => ({
      ...condition,
      expectedRevision: revision(state, condition.aggregate) ?? condition.expectedRevision,
    })),
  };
}
export function retryableMutationError(error: unknown) {
  return (
    !(error instanceof WebReloadRequired) &&
    (!(error instanceof ApiError) ||
      error.status >= 500 ||
      error.status === 408 ||
      error.status === 429)
  );
}

/** Waits while the outbox says a busy Server holds the delivery back, as it reads now. */
async function heldUntil(mutationId: string) {
  for (;;) {
    const notBefore = pendingMutations().find(
      (request) => request.mutationId === mutationId,
    )?.notBefore;
    if (notBefore === undefined || notBefore <= Date.now()) return;
    await new Promise((resolve) => setTimeout(resolve, notBefore - Date.now()));
  }
}

export class MutationCoordinator {
  private running = new Map<
    string,
    { promise: Promise<string | undefined>; command: MutationCommand; scopes: string[] }
  >();
  private tails = new Map<string, Promise<void>>();
  private replaying: Promise<void> | null = null;
  /** A replay was asked for while one ran, which may have read the outbox too early. */
  private replayAgain = false;
  /** The replay set for the earliest delivery a busy Server held back, in this window. */
  private deferredReplay: ReturnType<typeof setTimeout> | undefined;
  constructor(
    private options: {
      sync: ProjectionSync;
      send: (request: PendingMutation) => Promise<MutationReceipt>;
      lookup: (clientId: string, mutationId: string) => Promise<MutationReceipt | null>;
      changed: () => void;
      /** A replay this coordinator started on its own failed. */
      replayFailed?: (reason: unknown) => void;
    },
  ) {}
  /** Replays when the earliest delivery a busy Server held back may go again. Another window
   * that holds one back changes the outbox, which calls this here too. */
  replayWhenDeferredEnds() {
    const now = Date.now();
    const next = Math.min(
      ...pendingMutations().flatMap((request) =>
        request.notBefore === undefined ? [] : [request.notBefore],
      ),
    );
    if (!Number.isFinite(next)) return;
    clearTimeout(this.deferredReplay);
    // A hold that already ended, as when the window that recorded it closed, goes at once.
    this.deferredReplay = setTimeout(
      () => {
        this.deferredReplay = undefined;
        this.replayWaiting();
      },
      Math.max(0, next - now),
    );
  }
  /** Another delivery just reached the Server, so what waits in the outbox may go too. */
  private replayWaiting() {
    const waiting = pendingMutations().some(
      (request) => !this.running.has(mutationKey(request.command)),
    );
    if (waiting) this.replay().catch((reason) => this.options.replayFailed?.(reason));
  }
  busy(scope: string) {
    return [...this.running.values()].some((entry) => entry.scopes.includes(scope));
  }
  pending(command: MutationCommand) {
    return this.running.has(mutationKey(command));
  }
  /** Waits until every in-flight mutation matching `predicate` has settled, ignoring its error. */
  async waitFor(predicate: (command: MutationCommand) => boolean) {
    const awaited = new Set<Promise<string | undefined>>();
    while (true) {
      const matching = [...this.running.values()]
        .filter((entry) => predicate(entry.command) && !awaited.has(entry.promise))
        .map((entry) => entry.promise);
      if (!matching.length) return;
      for (const promise of matching) awaited.add(promise);
      await Promise.allSettled(matching);
    }
  }
  /** The command already queued for the same intent, which has the same type, or `command`. */
  canonical<C extends MutationCommand>(command: C): C {
    const key = mutationKey(command);
    return (this.running.get(key)?.command ??
      pendingMutations().find((request) => mutationKey(request.command) === key)?.command ??
      command) as C;
  }
  run(
    command: MutationCommand,
    preconditions: MutationRequest["preconditions"] = [],
    validateBeforeSend?: (state: Projection) => void,
  ) {
    const key = mutationKey(command);
    const active = this.running.get(key);
    if (active) return active.promise;
    const stored = pendingMutations().find((request) => mutationKey(request.command) === key);
    const request: PendingMutation = stored ?? {
      clientId: clientId(),
      mutationId: uuidV7(),
      command,
      preconditions,
      targetDaemonId: mutationHost(command, this.options.sync.get()),
    };
    return this.enqueue(request, Boolean(stored), validateBeforeSend);
  }
  private enqueue(
    request: PendingMutation,
    previouslySent: boolean,
    validateBeforeSend?: (state: Projection) => void,
  ) {
    const key = mutationKey(request.command);
    const active = this.running.get(key);
    if (active) return active.promise;
    const scopes = [
      ...new Set([
        ...mutationScopes(request.command),
        ...(request.preconditions ?? []).map(({ aggregate }) =>
          "id" in aggregate ? `${aggregate.type}:${aggregate.id}` : aggregate.type,
        ),
      ]),
    ];
    const predecessors = scopes.flatMap((scope) => this.tails.get(scope) ?? []);
    // The entry leaves `running` before its caller sees the outcome, so a replay that follows a
    // failure sends the request again rather than getting the same failed promise back.
    let tail: Promise<void> | undefined;
    const promise: Promise<string | undefined> = Promise.all(predecessors)
      .then(() => this.execute(request, previouslySent, validateBeforeSend))
      .finally(() => {
        if (this.running.get(key)?.promise === promise) this.running.delete(key);
        for (const scope of scopes) if (this.tails.get(scope) === tail) this.tails.delete(scope);
        this.options.changed();
      });
    tail = promise.then(
      () => {},
      () => {},
    );
    for (const scope of scopes) this.tails.set(scope, tail);
    this.running.set(key, { command: request.command, promise, scopes });
    this.options.changed();
    return promise;
  }
  private async execute(
    initial: PendingMutation,
    previouslySent: boolean,
    validateBeforeSend?: (state: Projection) => void,
  ) {
    const { targetDaemonId, notBefore: _, ...initialRequest } = initial;
    let request = initialRequest;
    const started = performance.now();
    requireCompatibleServer();
    // An applied deletion has no target in a restarted client's projection. The
    // device-scoped receipt must be checked without trying to resolve or open it.
    let recovered = previouslySent
      ? await this.options.lookup(request.clientId, request.mutationId)
      : null;
    let state = this.options.sync.get();
    if (!state) state = await this.options.sync.reload();
    let daemonId = targetDaemonId ?? mutationHost(request.command, state);
    const missingTarget = (projection: Projection) =>
      !daemonId ||
      !projection.daemons[daemonId] ||
      satisfied(request.command, projection) ||
      (request.command.type !== "closedItemRestore" && !mutationHost(request.command, projection));
    if (!recovered && previouslySent && missingTarget(state)) {
      state = await this.options.sync.refresh();
      daemonId ??= mutationHost(request.command, state);
      if (missingTarget(state)) {
        if (daemonId && state.unopenedHosts?.includes(daemonId)) return;
        forgetMutation(request.mutationId);
        throw new Error(text("shell.sync.targetGone"));
      }
    }
    if (!recovered && !daemonId) throw new Error(text("shell.sync.hostMissing"));
    if (!previouslySent && rebasable(request.command, state))
      request = refreshPreconditions(request, state);
    for (let attempt = 0; ; attempt += 1) {
      requireCompatibleServer();
      let receipt: MutationReceipt;
      if (recovered) {
        receipt = recovered;
        recovered = null;
      } else {
        if (!daemonId) throw new Error(text("shell.sync.hostMissing"));
        // A busy Server may have held this delivery back from another window since it was read;
        // even an explicit repeat waits for the time it named.
        await heldUntil(request.mutationId);
        // A background replay can recover an applied close, but cannot repeat the person's
        // confirmation or flush edits. A new close goes through preparation again.
        if (
          previouslySent &&
          !validateBeforeSend &&
          (request.command.type === "workspaceDelete" ||
            request.command.type === "tabDelete" ||
            request.command.type === "tabClosePane")
        ) {
          forgetMutation(request.mutationId);
          throw new Error(text("workspaces.close.unconfirmed"));
        }
        // The projection may have advanced while another window held this request.
        if (validateBeforeSend) {
          const current = this.options.sync.get();
          if (!current) throw new Error(text("shell.sync.hostMissing"));
          validateBeforeSend(current);
        }
        rememberMutation({ ...request, targetDaemonId: daemonId });
        try {
          receipt = await this.options.send({ ...request, targetDaemonId: daemonId });
        } catch (reason) {
          if (reason instanceof WebReloadRequired) throw reason;
          // The Server said when it takes requests again; the outbox goes then.
          if (reason instanceof ApiError && reason.retryAfterSeconds !== undefined) {
            deferMutation(request.mutationId, Date.now() + reason.retryAfterSeconds * 1000);
            this.replayWhenDeferredEnds();
          }
          if (!retryableMutationError(reason)) {
            forgetMutation(request.mutationId);
            if (
              !previouslySent &&
              reason instanceof ApiError &&
              reason.code !== "reload_required" &&
              (reason.status === 404 || reason.status === 409)
            ) {
              const latest = await this.options.sync.refresh();
              if (satisfied(request.command, latest)) return;
            }
          }
          throw reason;
        }
      }
      recordTelemetry("sync.mutation_receipt", {
        tags: { kind: request.command.type, result: receipt.status },
        values: { attempt },
      });
      if (receipt.status === "applied" || receipt.status === "duplicate") {
        trackProjectionSequence(receipt.sequence, started, request.command.type);
        // Retain the SAME delivery ID until its result is visible. A timeout must not
        // turn the next click or reconnect into a second create/split.
        await this.options.sync.ensureSequence(receipt.sequence);
        forgetMutation(request.mutationId);
        this.replayWaiting();
        return request.mutationId;
      }
      forgetMutation(request.mutationId);
      if (receipt.status === "rejected") throw new Error(receipt.message);
      const latest = await this.options.sync.refresh();
      if (satisfied(request.command, latest)) return;
      if (attempt >= 1 || !rebasable(request.command, latest)) {
        throw new Error(text("shell.sync.refreshed"));
      }
      // The conflict is final and persisted under the old ID. Re-evaluate this safe
      // intent against the refreshed aggregate and use a new delivery identity.
      daemonId ??= mutationHost(request.command, latest);
      request = refreshPreconditions({ ...request, mutationId: uuidV7() }, latest);
    }
  }
  /** Sends what the outbox holds and waits for every running mutation, at most `timeoutMs`.
   * Failures stay where they are (in the outbox or reported by their caller). */
  async flush(timeoutMs: number) {
    const sent = Promise.allSettled([
      this.replay(),
      ...[...this.running.values()].map((entry) => entry.promise),
    ]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      sent,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
    clearTimeout(timer);
  }
  replay() {
    if (this.replaying) {
      this.replayAgain = true;
      return this.replaying;
    }
    const replay = (async () => {
      // A failure that left the outbox is final and is reported. One that stays may still go in
      // a later pass, so it is reported only if its delivery still waits when the replay ends.
      const final: unknown[] = [];
      const waiting = new Map<string, unknown>();
      do {
        this.replayAgain = false;
        for (const request of pendingMutations()) {
          if (reloadRequired()) break;
          if ((request.notBefore ?? 0) > Date.now()) {
            this.replayWhenDeferredEnds();
            continue;
          }
          // An ended hold is dropped as the delivery is tried, so a delivery that keeps failing
          // does not schedule replays by a time already past.
          if (request.notBefore !== undefined) releaseMutation(request.mutationId);
          // Keyed by the command, not the delivery ID: a conflict rebases it under a new one.
          const key = mutationKey(request.command);
          try {
            await this.enqueue(request, true);
          } catch (reason) {
            const stays = pendingMutations().some(
              (pending) => mutationKey(pending.command) === key,
            );
            if (stays) waiting.set(key, reason);
            else final.push(reason);
          }
        }
      } while (this.replayAgain && !reloadRequired());
      // A permanent failure never prevents a later independent request from running.
      const still = new Set(pendingMutations().map((pending) => mutationKey(pending.command)));
      const failure = final[0] ?? [...waiting].find(([id]) => still.has(id))?.[1];
      if (failure !== undefined) throw failure;
    })();
    this.replaying = replay;
    void replay
      .finally(() => {
        if (this.replaying === replay) this.replaying = null;
      })
      .catch(() => {});
    return replay;
  }
}
