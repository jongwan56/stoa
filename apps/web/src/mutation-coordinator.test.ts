// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ApiError, type MutationReceipt } from "./api";
import type { BootstrapSnapshot } from "./generated/v3-bootstrap.schema";
import type { MutationCommand, MutationRequest } from "./generated/v3-mutation.schema";
import { uuidV7 } from "./ids";
import { projectionFromSnapshot } from "./model";
import { MutationCoordinator } from "./mutation-coordinator";
import { deferMutation, pendingMutations, rememberMutation } from "./mutation-outbox";
import { ProjectionSync } from "./projection-sync";

vi.mock("./telemetry", () => ({ recordTelemetry: vi.fn(), trackProjectionSequence: vi.fn() }));
const daemonId = uuidV7(),
  tabId = uuidV7(),
  workspaceId = uuidV7(),
  p1 = uuidV7(),
  p2 = uuidV7();
function snapshot(sequence = 1, revision = 1, panes = [p1, p2]): BootstrapSnapshot {
  return {
    sequence,
    workspaceIndex: { revision: 0, workspaceIds: [workspaceId] },
    daemons: [{ id: daemonId, name: "Host", revision: 0, status: "online" }],
    workspaces: [{ id: workspaceId, daemonId, name: "Workspace", revision: 0, tabIds: [tabId] }],
    tabs: [
      {
        id: tabId,
        workspaceId,
        name: "Tab",
        revision,
        layout: { type: "leaf", paneId: panes[0] ?? p1 },
        panes: Object.fromEntries(panes.map((id) => [id, { id, content: { type: "terminal" } }])),
      },
    ],
  };
}
const close = (paneId = p1): MutationCommand => ({ type: "tabClosePane", tabId, paneId });
// Background retries use a split: a close needs a live guard to be sent again.
const split = () =>
  ({
    type: "tabSplitPane",
    tabId,
    paneId: p1,
    newPaneId: uuidV7(),
    axis: "horizontal",
    ratio: 5000,
  }) as const;
const conditions = [{ aggregate: { type: "tab" as const, id: tabId }, expectedRevision: 1 }];
function setup(load = vi.fn(async () => snapshot(2, 2, [p2]))) {
  /** Each check the Server has yet to answer. */
  const checks: ((answered: boolean) => void)[] = [];
  const sync = new ProjectionSync(
    projectionFromSnapshot(snapshot()),
    load,
    () => new Promise((resolve) => checks.push(resolve)),
  );
  const answer = () => {
    for (const resolve of checks.splice(0)) resolve(true);
  };
  const send = vi.fn<(request: MutationRequest) => Promise<MutationReceipt>>();
  const changed = vi.fn();
  const lookup = vi
    .fn<(clientId: string, mutationId: string) => Promise<MutationReceipt | null>>()
    .mockResolvedValue(null);
  const coordinator = new MutationCoordinator({ sync, send, lookup, changed });
  return { sync, send, lookup, changed, coordinator, load, answer };
}
beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());
test("coalesces repeated close clicks and stays pending until the successful result is visible", async () => {
  const { send, coordinator, sync } = setup();
  send.mockResolvedValue({ status: "applied", sequence: 2, revisions: [] });
  const first = coordinator.run(close(), conditions);
  expect(coordinator.run(close(), conditions)).toBe(first);
  await vi.advanceTimersByTimeAsync(0);
  expect(send).toHaveBeenCalledOnce();
  expect(coordinator.pending(close())).toBe(true);
  expect(pendingMutations()).toHaveLength(1);
  sync.update(projectionFromSnapshot(snapshot(2, 2, [p2])));
  await first;
  expect(pendingMutations()).toHaveLength(0);
});
test("successful HTTP response converges through bootstrap when the Server's answer lacks it", async () => {
  const { send, coordinator, sync, load, answer } = setup();
  send.mockResolvedValue({ status: "applied", sequence: 2, revisions: [] });
  const result = coordinator.run(close(), conditions);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(load).not.toHaveBeenCalled();
  answer();
  await result;
  expect(load).toHaveBeenCalledOnce();
  expect(sync.get()?.tabs[tabId]?.panes[p1]).toBeUndefined();
});
test("serializes two closes on the same tab and uses the resulting revision", async () => {
  const { send, coordinator, sync } = setup();
  send.mockImplementation(async (request) => {
    const first = request.command.paneId === p1;
    expect(request.preconditions?.[0]?.expectedRevision).toBe(first ? 1 : 2);
    sync.update(projectionFromSnapshot(snapshot(first ? 2 : 3, first ? 2 : 3, first ? [p2] : [])));
    return { status: "applied", sequence: first ? 2 : 3, revisions: [] };
  });
  await Promise.all([
    coordinator.run(close(p1), conditions),
    coordinator.run(close(p2), conditions),
  ]);
  expect(send).toHaveBeenCalledTimes(2);
});
test("re-evaluates a close on conflict, preserving the independently added pane", async () => {
  const added = uuidV7();
  const { send, coordinator, sync } = setup(vi.fn(async () => snapshot(2, 2, [p1, p2, added])));
  send
    .mockResolvedValueOnce({ status: "conflict", conflicts: [] })
    .mockImplementationOnce(async (request) => {
      expect(request.preconditions?.[0]?.expectedRevision).toBe(2);
      sync.update(projectionFromSnapshot(snapshot(3, 3, [p2, added])));
      return { status: "applied", sequence: 3, revisions: [] };
    });
  await coordinator.run(close(), conditions);
  expect(send.mock.calls[0]?.[0].mutationId).not.toBe(send.mock.calls[1]?.[0].mutationId);
  expect(sync.get()?.tabs[tabId]?.panes[added]).toBeDefined();
});
test("an agent's replacement is one intent and rebases on a conflict while the agent remains", async () => {
  const added = uuidV7();
  const { send, coordinator, sync } = setup(vi.fn(async () => snapshot(2, 2, [p1, p2, added])));
  const replace: MutationCommand = {
    type: "tabReplaceRootAgentWithDraft",
    tabId,
    paneId: p1,
    newPaneId: uuidV7(),
    cwd: "/repo",
    target: { kind: "draft", draftId: "fresh", attachments: [] },
  };
  send
    .mockResolvedValueOnce({ status: "conflict", conflicts: [] })
    .mockImplementationOnce(async (request) => {
      expect(request.command).toEqual(replace);
      expect(request.preconditions?.[0]?.expectedRevision).toBe(2);
      sync.update(projectionFromSnapshot(snapshot(3, 3, [p2, added])));
      return { status: "applied", sequence: 3, revisions: [] };
    });
  const replacing = coordinator.run(replace, conditions);
  expect(coordinator.run({ ...replace, newPaneId: uuidV7() }, conditions)).toBe(replacing);
  await replacing;
  expect(send).toHaveBeenCalledTimes(2);
});
test("does not overwrite a newer absolute layout after a conflict", async () => {
  const { send, coordinator } = setup();
  send.mockResolvedValue({ status: "conflict", conflicts: [] });
  await expect(
    coordinator.run(
      { type: "tabResizeSplit", tabId, layout: { type: "leaf", paneId: p1 } },
      conditions,
    ),
  ).rejects.toThrow("최신 상태");
  expect(send).toHaveBeenCalledOnce();
  expect(pendingMutations()).toHaveLength(0);
});
test("already deleted pane is a completed close, not a permanent 404 loop", async () => {
  const { send, coordinator } = setup();
  send.mockRejectedValue(new ApiError("대상을 찾을 수 없습니다.", 404));
  await coordinator.run(close(), conditions);
  expect(pendingMutations()).toHaveLength(0);
});
test("failed reconciliation retains delivery identity and retries as duplicate", async () => {
  const load = vi.fn(async () => {
    throw new Error("offline");
  });
  const { send, coordinator, sync, lookup, answer } = setup(load);
  send.mockResolvedValue({ status: "applied", sequence: 2, revisions: [] });
  const failed = expect(coordinator.run(close(), conditions)).rejects.toThrow("offline");
  await vi.advanceTimersByTimeAsync(0);
  answer();
  await failed;
  const id = pendingMutations()[0]?.mutationId;
  sync.update(projectionFromSnapshot(snapshot(2, 2, [p2])));
  lookup.mockResolvedValue({ status: "duplicate", sequence: 2, revisions: [] });
  await coordinator.run(close(), conditions);
  expect(lookup.mock.calls[0]?.[1]).toBe(id);
  expect(send).toHaveBeenCalledOnce();
  expect(pendingMutations()).toHaveLength(0);
});
test("permanent outbox failure does not prevent the next independent delivery", async () => {
  const { send, coordinator } = setup();
  const one: MutationRequest = {
    clientId: uuidV7(),
    mutationId: uuidV7(),
    command: { type: "tabRename", tabId: uuidV7(), name: "Missing" },
  };
  const two: MutationRequest = {
    clientId: uuidV7(),
    mutationId: uuidV7(),
    command: { type: "tabRename", tabId, name: "Valid" },
  };
  rememberMutation(one);
  rememberMutation(two);
  send.mockResolvedValueOnce({ status: "applied", sequence: 1, revisions: [] });
  await expect(coordinator.replay()).rejects.toThrow("대상이 사라져");
  expect(send).toHaveBeenCalledOnce();
  expect(pendingMutations()).toHaveLength(0);
});
test("network failures keep the original create destination and ID for retry", async () => {
  const { send, coordinator } = setup();
  const first = split();
  send.mockRejectedValueOnce(new TypeError("network"));
  await expect(coordinator.run(first, conditions)).rejects.toThrow("network");
  const retry = { ...first, newPaneId: uuidV7() };
  expect(coordinator.canonical(retry)).toEqual(first);
  send.mockResolvedValue({ status: "duplicate", sequence: 1, revisions: [] });
  await coordinator.run(retry, conditions);
  expect(send.mock.calls[1]?.[0].mutationId).toBe(send.mock.calls[0]?.[0].mutationId);
  expect(send.mock.calls[1]?.[0].command).toEqual(first);
});
test("the outbox goes after another delivery reaches the Server or when a busy Server says, never on a clock", async () => {
  const { send, coordinator, sync } = setup();
  const another = uuidV7();
  const current = snapshot();
  const source = current.tabs[0];
  if (!source) throw new Error("missing tab fixture");
  current.tabs.push({ ...source, id: another });
  sync.update(projectionFromSnapshot(current));
  const rename = (name: string): MutationCommand => ({ type: "tabRename", tabId: another, name });
  send.mockRejectedValueOnce(new TypeError("network"));
  await expect(coordinator.run(rename("Waiting"))).rejects.toThrow("network");
  expect(pendingMutations()).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(send).toHaveBeenCalledOnce();
  // A busy Server names when to come back.
  send.mockRejectedValueOnce(new ApiError("busy", 429, { retryAfterSeconds: 30 }));
  await expect(coordinator.run(rename("Waiting"))).rejects.toThrow("busy");
  expect(send).toHaveBeenCalledTimes(2);
  send.mockResolvedValue({ status: "applied", sequence: 1, revisions: [] });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(send).toHaveBeenCalledTimes(3);
  expect(pendingMutations()).toHaveLength(0);
  // Another delivery that gets through takes the waiting one with it.
  send.mockRejectedValueOnce(new TypeError("network"));
  await expect(coordinator.run(rename("Later"))).rejects.toThrow("network");
  expect(pendingMutations()).toHaveLength(1);
  await coordinator.run(close(), conditions).catch(() => {});
  await vi.advanceTimersByTimeAsync(0);
  expect(send.mock.calls.map(([request]) => request.command.type)).toEqual([
    "tabRename",
    "tabRename",
    "tabRename",
    "tabRename",
    "tabClosePane",
    "tabRename",
  ]);
  expect(pendingMutations()).toHaveLength(0);
});
test("a replay asked for while one runs goes over the outbox again", async () => {
  const { send, coordinator } = setup();
  let finish: (receipt: MutationReceipt) => void = () => {};
  const first: MutationRequest = {
    clientId: uuidV7(),
    mutationId: uuidV7(),
    command: { type: "tabRename", tabId, name: "First" },
  };
  rememberMutation(first);
  send.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const running = coordinator.replay();
  await vi.advanceTimersByTimeAsync(0);
  // Written after the running replay read the outbox.
  const later: MutationRequest = {
    clientId: uuidV7(),
    mutationId: uuidV7(),
    command: { type: "tabRename", tabId, name: "Later" },
  };
  rememberMutation(later);
  send.mockResolvedValue({ status: "applied", sequence: 1, revisions: [] });
  expect(coordinator.replay()).toBe(running);
  finish({ status: "applied", sequence: 1, revisions: [] });
  await running;
  expect(send.mock.calls.map(([request]) => request.mutationId)).toContain(later.mutationId);
  expect(pendingMutations()).toHaveLength(0);
});
test("a replay asked for during a failing send sends it again and reports only what still fails", async () => {
  const { send, coordinator } = setup();
  const waiting: MutationRequest = {
    clientId: uuidV7(),
    mutationId: uuidV7(),
    command: { type: "tabRename", tabId, name: "Waiting" },
  };
  rememberMutation(waiting);
  let fail: (reason: unknown) => void = () => {};
  send.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        fail = reject;
      }),
  );
  const running = coordinator.replay();
  await vi.advanceTimersByTimeAsync(0);
  // The Host became ready while the first try waited for it.
  coordinator.replay();
  send.mockResolvedValue({ status: "applied", sequence: 1, revisions: [] });
  fail(new TypeError("network"));
  await expect(running).resolves.toBeUndefined();
  expect(send).toHaveBeenCalledTimes(2);
  expect(pendingMutations()).toHaveLength(0);
});
test("a replay reports a final refusal and leaves a busy Server's request until its Retry-After", async () => {
  const { send, coordinator, sync } = setup();
  const other = uuidV7();
  const current = snapshot();
  const source = current.tabs[0];
  if (!source) throw new Error("missing tab fixture");
  current.tabs.push({ ...source, id: other });
  sync.update(projectionFromSnapshot(current));
  const entry = (tab: string, name: string): MutationRequest => ({
    clientId: uuidV7(),
    mutationId: uuidV7(),
    command: { type: "tabRename", tabId: tab, name },
  });
  const sent = entry(tabId, "Sent");
  const busy = entry(other, "Busy");
  rememberMutation(sent);
  rememberMutation(busy);
  send.mockImplementation(async (request) => {
    if (request.mutationId === busy.mutationId && send.mock.calls.length === 2)
      throw new ApiError("busy", 429, { retryAfterSeconds: 30 });
    return { status: "applied", sequence: 1, revisions: [] };
  });
  await expect(coordinator.replay()).rejects.toThrow("busy");
  // The first delivery got through, but the busy one waits for the time the Server named.
  expect(send).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(29_000);
  expect(send).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(send).toHaveBeenCalledTimes(3);
  expect(pendingMutations()).toHaveLength(0);

  // A final refusal is reported even when a later pass finds nothing left to send.
  const refused = entry(tabId, "Refused");
  const after = entry(other, "After");
  rememberMutation(after);
  rememberMutation(refused);
  send.mockImplementation(async (request) =>
    request.mutationId === refused.mutationId
      ? { status: "rejected", code: "test", message: "거절되었습니다." }
      : { status: "applied", sequence: 1, revisions: [] },
  );
  await expect(coordinator.replay()).rejects.toThrow("거절되었습니다.");
  expect(pendingMutations()).toHaveLength(0);
});
test("a replayed delivery rebased under a new ID that later goes is not reported as failed", async () => {
  const added = uuidV7();
  const { send, coordinator, sync } = setup(vi.fn(async () => snapshot(2, 2, [p1, p2, added])));
  const command = split();
  rememberMutation({
    clientId: uuidV7(),
    mutationId: uuidV7(),
    command,
    preconditions: conditions,
  });
  send
    .mockResolvedValueOnce({ status: "conflict", conflicts: [] })
    .mockRejectedValueOnce(new TypeError("network"))
    .mockImplementationOnce(async () => {
      sync.update(projectionFromSnapshot(snapshot(3, 3, [p1, p2, added, command.newPaneId])));
      return { status: "applied", sequence: 3, revisions: [] };
    });
  const replaying = coordinator.replay();
  // Asked again while the first pass runs, as another delivery reaching the Server does.
  coordinator.replay();
  await expect(replaying).resolves.toBeUndefined();
  expect(send).toHaveBeenCalledTimes(3);
  expect(send.mock.calls[1]?.[0].mutationId).toBe(send.mock.calls[2]?.[0].mutationId);
  expect(pendingMutations()).toHaveLength(0);
});
test("a busy Server's Retry-After holds the delivery in every window and an explicit repeat", async () => {
  const first = setup();
  first.send.mockRejectedValueOnce(new ApiError("busy", 429, { retryAfterSeconds: 30 }));
  await expect(first.coordinator.run(close(), conditions)).rejects.toThrow("busy");
  expect(pendingMutations()[0]?.notBefore).toBeGreaterThan(Date.now());
  // Another window, or this page reloaded, reads the same outbox.
  const other = setup();
  other.send.mockImplementation(async () => {
    other.sync.update(projectionFromSnapshot(snapshot(2, 2, [p2])));
    return { status: "applied", sequence: 2, revisions: [] };
  });
  await other.coordinator.replay();
  expect(other.send).not.toHaveBeenCalled();
  // The person repeating the action waits for the same time; nothing is sent before it.
  const validate = vi.fn();
  const repeated = other.coordinator.run(close(), conditions, validate);
  await vi.advanceTimersByTimeAsync(0);
  const changed = projectionFromSnapshot(snapshot(2, 2, [p1, p2, uuidV7()]));
  other.sync.update(changed);
  await vi.advanceTimersByTimeAsync(29_000);
  expect(other.send).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_000);
  await repeated;
  expect(validate).toHaveBeenCalledWith(changed);
  expect(other.send).toHaveBeenCalledOnce();
  expect(other.send.mock.calls[0]?.[0]).not.toHaveProperty("notBefore");
  expect(pendingMutations()).toHaveLength(0);
});
test("a busy Server's deadline rechecks an unconfirmed close without sending it again", async () => {
  const { send, coordinator, lookup } = setup();
  send.mockRejectedValueOnce(new ApiError("busy", 503, { retryAfterSeconds: 5 }));
  await expect(coordinator.run(close(), conditions, vi.fn())).rejects.toThrow("busy");
  await vi.advanceTimersByTimeAsync(4999);
  expect(lookup).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(lookup).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();
  expect(pendingMutations()).toEqual([]);
});
test("a hold another window records while a replay looks up its receipt still holds", async () => {
  const { send, coordinator, sync, lookup } = setup();
  const command = split();
  const waiting: MutationRequest = {
    clientId: uuidV7(),
    mutationId: uuidV7(),
    command,
    preconditions: conditions,
  };
  rememberMutation(waiting);
  let answer: (receipt: MutationReceipt | null) => void = () => {};
  lookup.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  send.mockImplementation(async () => {
    sync.update(projectionFromSnapshot(snapshot(2, 2, [p1, p2, command.newPaneId])));
    return { status: "applied", sequence: 2, revisions: [] };
  });
  const replaying = coordinator.replay();
  await vi.advanceTimersByTimeAsync(0);
  deferMutation(waiting.mutationId, Date.now() + 30_000);
  answer(null);
  await vi.advanceTimersByTimeAsync(29_000);
  expect(send).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_000);
  await replaying;
  expect(send).toHaveBeenCalledOnce();
});
test("a hold that ended before this window heard of it goes at once", async () => {
  const { send, coordinator, sync } = setup();
  const command = split();
  const held: MutationRequest = {
    clientId: uuidV7(),
    mutationId: uuidV7(),
    command,
    preconditions: conditions,
  };
  rememberMutation(held);
  deferMutation(held.mutationId, Date.now() - 1);
  send.mockImplementation(async () => {
    sync.update(projectionFromSnapshot(snapshot(2, 2, [p1, p2, command.newPaneId])));
    return { status: "applied", sequence: 2, revisions: [] };
  });
  coordinator.replayWhenDeferredEnds();
  await vi.advanceTimersByTimeAsync(0);
  expect(send).toHaveBeenCalledOnce();
});
test("a delivery whose hold ended and that keeps failing does not replay in a loop", async () => {
  const { send, coordinator, lookup, sync } = setup();
  const other = uuidV7();
  const current = snapshot();
  const source = current.tabs[0];
  if (!source) throw new Error("missing tab fixture");
  current.tabs.push({ ...source, id: other });
  sync.update(projectionFromSnapshot(current));
  const ended: MutationRequest = {
    clientId: uuidV7(),
    mutationId: uuidV7(),
    command: { type: "tabRename", tabId, name: "Ended" },
  };
  const held: MutationRequest = {
    clientId: uuidV7(),
    mutationId: uuidV7(),
    command: { type: "tabRename", tabId: other, name: "Held" },
  };
  rememberMutation(ended);
  rememberMutation(held);
  deferMutation(ended.mutationId, Date.now() - 1);
  deferMutation(held.mutationId, Date.now() + 60_000);
  lookup.mockRejectedValue(new TypeError("network"));
  await coordinator.replay().catch(() => {});
  await vi.advanceTimersByTimeAsync(1_000);
  // One try of the ended delivery, not one per tick of a zero-delay loop.
  expect(lookup).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
});
test("flush delivers the outbox and running mutations before logout clears them", async () => {
  const { send, coordinator, sync } = setup();
  const another = uuidV7();
  const current = snapshot();
  const source = current.tabs[0];
  if (!source) throw new Error("missing tab fixture");
  current.tabs.push({ ...source, id: another });
  sync.update(projectionFromSnapshot(current));
  const stored: MutationRequest = {
    clientId: uuidV7(),
    mutationId: uuidV7(),
    // Another Tab, so it does not wait behind the running close.
    command: { type: "tabRename", tabId: another, name: "Saved before logout" },
  };
  rememberMutation(stored);
  let applyClose: (receipt: MutationReceipt) => void = () => {};
  send.mockImplementation(async (request) =>
    request.mutationId === stored.mutationId
      ? { status: "applied", sequence: 1, revisions: [] }
      : new Promise((resolve) => {
          applyClose = resolve;
        }),
  );
  const running = coordinator.run(close(), conditions);
  let flushed = false;
  const flush = coordinator.flush(5_000).then(() => {
    flushed = true;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(send.mock.calls.map(([request]) => request.command.type).sort()).toEqual([
    "tabClosePane",
    "tabRename",
  ]);
  expect(flushed).toBe(false);
  applyClose({ status: "applied", sequence: 1, revisions: [] });
  await running;
  await flush;
  expect(pendingMutations()).toHaveLength(0);
});
test("flush gives up after its bound and leaves the unsent mutation in the outbox", async () => {
  const { send, coordinator } = setup();
  send.mockImplementation(() => new Promise(() => {}));
  rememberMutation({
    clientId: uuidV7(),
    mutationId: uuidV7(),
    command: { type: "tabRename", tabId, name: "Unreachable" },
  });
  let flushed = false;
  const flush = coordinator.flush(5_000).then(() => {
    flushed = true;
  });
  await vi.advanceTimersByTimeAsync(4_999);
  expect(flushed).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await flush;
  expect(send).toHaveBeenCalledTimes(1);
  expect(pendingMutations()).toHaveLength(1);
});
test("waitFor settles only after matching running mutations complete", async () => {
  const { send, coordinator, sync } = setup();
  let finishClose: (receipt: MutationReceipt) => void = () => {};
  send.mockImplementation(async (request) =>
    request.command.type === "tabClosePane"
      ? new Promise((resolve) => {
          finishClose = resolve;
        })
      : new Promise(() => {}),
  );
  const closing = coordinator.run(close(), conditions);
  void coordinator.run({ type: "tabRename", tabId: uuidV7(), name: "Other" });
  let ready = false;
  const waiting = coordinator
    .waitFor((command) => command.type === "tabClosePane")
    .then(() => {
      ready = true;
    });
  await vi.advanceTimersByTimeAsync(0);
  expect(ready).toBe(false);
  sync.update(projectionFromSnapshot(snapshot(2, 2, [p2])));
  finishClose({ status: "applied", sequence: 2, revisions: [] });
  await closing;
  await waiting;
  expect(ready).toBe(true);
});

test("a restarted outbox checks the deletion receipt before resolving a deleted Workspace", async () => {
  const { coordinator, sync, lookup, send } = setup();
  const request = {
    targetDaemonId: daemonId,
    clientId: uuidV7(),
    mutationId: uuidV7(),
    command: { type: "workspaceDelete" as const, workspaceId },
  };
  rememberMutation(request);
  sync.update(projectionFromSnapshot({ ...snapshot(3), workspaces: [], tabs: [] }));
  lookup.mockResolvedValue({ status: "duplicate", sequence: 3, revisions: [] });
  await coordinator.replay();
  expect(lookup).toHaveBeenCalledWith(request.clientId, request.mutationId);
  expect(send).not.toHaveBeenCalled();
  expect(pendingMutations()).toEqual([]);
});

test("a disappeared deletion target without a receipt is reported and never retried", async () => {
  const removed = { ...snapshot(3), workspaces: [], tabs: [] };
  const { coordinator, sync, lookup, send } = setup(vi.fn(async () => removed));
  const request = {
    targetDaemonId: daemonId,
    clientId: uuidV7(),
    mutationId: uuidV7(),
    command: { type: "workspaceDelete" as const, workspaceId },
  };
  rememberMutation(request);
  sync.update(projectionFromSnapshot(removed));
  await expect(coordinator.replay()).rejects.toThrow("결과가 없고 대상이 사라져");
  expect(pendingMutations()).toEqual([]);
  await coordinator.replay();
  expect(lookup).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
});

test.each([null, { status: "conflict" as const, conflicts: [] }])(
  "a close without a live guard only checks the receipt (%j)",
  async (receipt) => {
    const changed = snapshot(2, 2, [p1, p2, uuidV7()]);
    const { coordinator, sync, send, lookup } = setup(vi.fn(async () => changed));
    send.mockRejectedValueOnce(new TypeError("network"));
    await expect(
      coordinator.run({ type: "tabDelete", tabId }, conditions, vi.fn()),
    ).rejects.toThrow("network");
    sync.update(projectionFromSnapshot(changed));
    lookup.mockResolvedValue(receipt);
    await expect(coordinator.replay()).rejects.toThrow("닫기 요청의 처리 결과");
    expect(send).toHaveBeenCalledOnce();
    expect(pendingMutations()).toEqual([]);
  },
);

test("a locked Host keeps its pending mutation until its Workspace can be opened", async () => {
  const locked = { ...snapshot(), workspaces: [], tabs: [], unopenedHosts: [daemonId] };
  const { coordinator, sync, send } = setup(vi.fn(async () => locked));
  const request = {
    targetDaemonId: daemonId,
    clientId: uuidV7(),
    mutationId: uuidV7(),
    command: { type: "workspaceRename" as const, workspaceId, name: "Saved" },
  };
  rememberMutation(request);
  sync.update(projectionFromSnapshot(locked));
  await coordinator.replay();
  expect(send).not.toHaveBeenCalled();
  expect(pendingMutations()).toEqual([request]);
  sync.update(projectionFromSnapshot(snapshot()));
  send.mockResolvedValue({ status: "applied", sequence: 1, revisions: [] });
  await coordinator.replay();
  expect(send).toHaveBeenCalledWith(request);
  expect(pendingMutations()).toEqual([]);
});
