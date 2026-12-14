// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { BootstrapSnapshot } from "./generated/v3-bootstrap.schema";
import { projectionFromSnapshot } from "./model";
import {
  CONTROL_DEADLINE_MS,
  CONTROL_HEARTBEAT_MS,
  ControlHeartbeat,
  ProjectionSync,
  withoutLockedHosts,
} from "./projection-sync";

import { openEntries } from "./search/open-items";

function snapshot(sequence: number): BootstrapSnapshot {
  return {
    sequence,
    workspaceIndex: { revision: 0, workspaceIds: [] },
    workspaces: [],
    tabs: [],
    daemons: [],
  };
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());
test("uses a timely batch without an HTTP reload", async () => {
  const load = vi.fn(async () => snapshot(2));
  const sync = new ProjectionSync(projectionFromSnapshot(snapshot(1)), load);
  const result = sync.ensureSequence(2);
  sync.apply({ sequence: 2, changes: [] });
  await result;
  expect(load).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
test("asks the Server for what it lacks and reads the snapshot only when the answer lacks it too", async () => {
  const lag = vi.fn();
  const load = vi.fn(async () => snapshot(3));
  let answer!: (answered: boolean) => void;
  const confirm = vi.fn((_after: number) => new Promise<boolean>((resolve) => (answer = resolve)));
  const sync = new ProjectionSync(projectionFromSnapshot(snapshot(1)), load, confirm, lag);
  // A batch the answer carries is enough.
  const carried = sync.ensureSequence(2);
  expect(confirm).toHaveBeenCalledWith(1);
  sync.apply({ sequence: 2, changes: [] });
  answer(true);
  await carried;
  expect(load).not.toHaveBeenCalled();
  // An answer that does not bring it means the Server's batches missed it: read the snapshot.
  const missing = sync.ensureSequence(3);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(load).not.toHaveBeenCalled();
  answer(true);
  await missing;
  expect(sync.get()?.sequence).toBe(3);
  expect(lag).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
test("coalesces concurrent snapshots without regressing a newer live batch", async () => {
  let finish!: (value: BootstrapSnapshot) => void;
  const load = vi.fn(
    () =>
      new Promise<BootstrapSnapshot>((resolve) => {
        finish = resolve;
      }),
  );
  const sync = new ProjectionSync(projectionFromSnapshot(snapshot(1)), load);
  const first = sync.reload();
  expect(sync.reload()).toBe(first);
  sync.apply({ sequence: 2, changes: [] });
  finish(snapshot(1));
  expect((await first).sequence).toBe(2);
  expect(load).toHaveBeenCalledOnce();
});
test("a Host status announced while a snapshot is read outlives that snapshot", async () => {
  // Status messages do not advance the sequence, so the snapshot cannot tell it is older.
  const withHost = (sequence: number, status: "online" | "reconnecting"): BootstrapSnapshot => ({
    ...snapshot(sequence),
    daemons: [{ id: "host", name: "Host", revision: 0, status }],
  });
  let finish!: (value: BootstrapSnapshot) => void;
  const load = vi.fn(
    () =>
      new Promise<BootstrapSnapshot>((resolve) => {
        finish = resolve;
      }),
  );
  const sync = new ProjectionSync(projectionFromSnapshot(withHost(1, "reconnecting")), load);
  const reading = sync.reload();
  sync.hostStatus({ daemonId: "host", status: "online" });
  expect(sync.get()?.daemons.host?.status).toBe("online");
  finish(withHost(2, "reconnecting"));
  await reading;
  expect(sync.get()?.daemons.host?.status).toBe("online");
  // A later snapshot is newer than the status, which no longer applies.
  const next = sync.reload();
  finish(withHost(3, "reconnecting"));
  await next;
  expect(sync.get()?.daemons.host?.status).toBe("reconnecting");
});
test("reads again when an earlier in-flight snapshot predates the committed receipt", async () => {
  let finish!: (value: BootstrapSnapshot) => void;
  const load = vi
    .fn<() => Promise<BootstrapSnapshot>>()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValue(snapshot(2));
  const sync = new ProjectionSync(projectionFromSnapshot(snapshot(1)), load);
  void sync.reload();
  const result = sync.ensureSequence(2);
  await vi.advanceTimersByTimeAsync(0);
  finish(snapshot(1));
  await result;
  expect(load).toHaveBeenCalledTimes(2);
});
test("failed reconciliation rejects instead of claiming the mutation is visible", async () => {
  const sync = new ProjectionSync(projectionFromSnapshot(snapshot(1)), async () => {
    throw new Error("offline");
  });
  await expect(sync.ensureSequence(2)).rejects.toThrow("offline");
});
test("detects an OPEN but unresponsive control socket and ignores unrelated pong", async () => {
  const send = vi.fn();
  const expired = vi.fn();
  const heartbeat = new ControlHeartbeat(send, expired);
  heartbeat.start();
  heartbeat.pong("wrong");
  await vi.advanceTimersByTimeAsync(CONTROL_DEADLINE_MS);
  expect(expired).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
test("matching pong renews heartbeat; stop releases every timer", async () => {
  const send = vi.fn();
  const expired = vi.fn();
  const heartbeat = new ControlHeartbeat(send, expired);
  heartbeat.start();
  heartbeat.pong(send.mock.calls[0]?.[0] as string);
  await vi.advanceTimersByTimeAsync(CONTROL_HEARTBEAT_MS);
  expect(send).toHaveBeenCalledTimes(2);
  expect(expired).not.toHaveBeenCalled();
  heartbeat.stop();
  expect(vi.getTimerCount()).toBe(0);
});

test("receipt-only fork recovery starts a fresh snapshot after an older in-flight read", async () => {
  let finish!: (value: BootstrapSnapshot) => void;
  const load = vi
    .fn<() => Promise<BootstrapSnapshot>>()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValue(snapshot(2));
  const sync = new ProjectionSync(projectionFromSnapshot(snapshot(1)), load);
  void sync.reload();
  const fresh = sync.refresh();
  finish(snapshot(1));
  expect((await fresh).sequence).toBe(2);
  expect(load).toHaveBeenCalledTimes(2);
});

test("the published projection keeps locked Host placeholders but removes their Workspaces, paths and Pane indexes", () => {
  const raw = projectionFromSnapshot({
    ...snapshot(5),
    workspaceIndex: { revision: 1, workspaceIds: ["w-a", "w-b"] },
    daemons: ["a", "b"].map((id) => ({
      id,
      name: id,
      revision: 0,
      status: "online",
    })),
    workspaces: ["a", "b"].map((id) => ({
      id: `w-${id}`,
      daemonId: id,
      name: `work-${id}`,
      revision: 0,
      tabIds: [`t-${id}`],
    })),
    tabs: [
      {
        id: "t-a",
        workspaceId: "w-a",
        name: "Tab",
        revision: 0,
        layout: { type: "leaf", paneId: "p-a" },
        panes: {
          "p-a": { id: "p-a", content: { type: "git", path: "/repo/a" } },
        },
      },
      {
        id: "t-b",
        workspaceId: "w-b",
        name: "Tab",
        revision: 0,
        layout: { type: "leaf", paneId: "p-b" },
        panes: {
          "p-b": {
            id: "p-b",
            content: {
              type: "work",
              sourcePaneId: "hidden",
              provider: "codex",
              cwd: "/secret/b",
              target: { path: "private-file" },
            },
          },
        },
      },
    ],
  });
  raw.terminalDirectories.b = { hidden: "/secret/b" };
  const visible = withoutLockedHosts(raw, (id) => id === "a");
  expect(Object.keys(visible.daemons)).toEqual(["a", "b"]);
  expect(visible.workspaceIndex.workspaceIds).toEqual(["w-a"]);
  expect(Object.keys(visible.workspaces)).toEqual(["w-a"]);
  expect(Object.keys(visible.tabs)).toEqual(["t-a"]);
  expect(visible.terminalDirectories.b).toBeUndefined();
  const indexed = openEntries({
    workspaces: Object.values(visible.workspaces),
    tabs: visible.tabs,
    identities: {},
    labels: new Map(),
    paneFallback: () => "Pane",
    tabTitle: (tab) => tab.name,
    directories: {},
    commands: {},
    conversations: new Map(),
  });
  expect(JSON.stringify(indexed)).toContain("/repo/a");
  expect(JSON.stringify(indexed)).not.toContain("/secret/b");
  expect(JSON.stringify(indexed)).not.toContain("private-file");
  expect(Object.keys(raw.tabs)).toEqual(["t-a", "t-b"]);
});
