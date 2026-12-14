import { describe, expect, test } from "vitest";
import type { BootstrapSnapshot } from "./generated/v3-bootstrap.schema";
import type { ChangeBatch } from "./generated/v3-server-message.schema";
import { uuidV7 } from "./ids";
import {
  applyBatch,
  projectionFromSnapshot,
  replaceAgentStatuses,
  replaceTerminalCommands,
  replaceTerminalDirectories,
  terminalCommandsByPane,
  terminalDirectoriesByPane,
  updateAgentStatus,
  updateDaemonStatus,
} from "./model";

const snapshot: BootstrapSnapshot = {
  sequence: 4,
  workspaceIndex: { revision: 0, workspaceIds: [] },
  daemons: [],
  workspaces: [],
  tabs: [],
};

describe("shared projection", () => {
  test("applies only the next sequence and ignores duplicates", () => {
    const state = projectionFromSnapshot(snapshot);
    const batch: ChangeBatch = {
      sequence: 5,
      changes: [
        {
          operation: "replace",
          aggregate: { type: "workspaceIndex" },
          revision: 1,
          value: { type: "workspaceIndex", value: { revision: 1, workspaceIds: [uuidV7()] } },
        },
      ],
    };
    const next = applyBatch(state, batch);
    expect(next.sequence).toBe(5);
    expect(next.workspaceIndex.revision).toBe(1);
    expect(applyBatch(next, batch)).toBe(next);
  });

  test("rejects a sequence gap so the caller can reload a snapshot", () => {
    const state = projectionFromSnapshot(snapshot);
    expect(() => applyBatch(state, { sequence: 6, changes: [] })).toThrow("sequence gap");
  });

  test("applies a Host's live status", () => {
    const daemonId = uuidV7();
    const state = projectionFromSnapshot({
      ...snapshot,
      daemons: [
        {
          id: daemonId,
          name: "Old host",
          revision: 0,
          status: "reconnecting",
        },
      ],
    });
    const next = updateDaemonStatus(state, daemonId, "online");
    expect(next.daemons[daemonId]?.status).toBe("online");
  });

  test("keeps live Host status while applying metadata changes", () => {
    const daemonId = uuidV7();
    const state = projectionFromSnapshot({
      ...snapshot,
      daemons: [
        {
          id: daemonId,
          name: "Old host",
          revision: 0,
          status: "online",
        },
      ],
    });
    const next = applyBatch(state, {
      sequence: state.sequence + 1,
      mutationId: uuidV7(),
      changes: [
        {
          operation: "replace",
          aggregate: { type: "daemon", id: daemonId },
          revision: 1,
          value: {
            type: "daemon",
            value: {
              id: daemonId,
              name: "New host",
              revision: 1,
              status: "offline",
            },
          },
        },
      ],
    });
    expect(next.daemons[daemonId]).toMatchObject({
      name: "New host",
      status: "online",
    });
  });
});

describe("UUIDv7 generation", () => {
  test("sets version and variant bits", () => {
    const id = uuidV7();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

test("runtime reports leave the Workspaces that views read as the same objects", () => {
  // A Terminal restarts when its Workspace's object changes, so an update that leaves a Workspace
  // alone must not replace it.
  const tab: BootstrapSnapshot["tabs"][number] = {
    id: "tab",
    workspaceId: "workspace",
    name: "Terminal",
    revision: 0,
    layout: { type: "leaf", paneId: "pane" },
    panes: { pane: { id: "pane", content: { type: "terminal" } } },
  };
  const raw = projectionFromSnapshot({
    ...snapshot,
    tabs: [tab],
    workspaces: [{ id: "workspace", daemonId: "host", name: "Work", revision: 0, tabIds: ["tab"] }],
  });
  const after = replaceTerminalDirectories(raw, "host", [{ paneId: "pane", directory: "~" }]);
  expect(after.workspaces.workspace).toBe(raw.workspaces.workspace);
  expect(after.tabs.tab).toBe(raw.tabs.tab);
});

test("each Daemon's Terminal command report replaces its previous one", () => {
  const state = projectionFromSnapshot({
    ...snapshot,
    terminalCommands: [{ daemonId: "d1", commands: [{ paneId: "p1", command: "cargo" }] }],
  });
  expect(terminalCommandsByPane(state.terminalCommands)).toEqual({ p1: "cargo" });

  const both = replaceTerminalCommands(state, "d2", [
    { paneId: "p2", command: "vim" },
    { paneId: "p3", command: "node" },
  ]);
  expect(terminalCommandsByPane(both.terminalCommands)).toEqual({
    p1: "cargo",
    p2: "vim",
    p3: "node",
  });
  // A Daemon's new report forgets Panes it no longer mentions, and leaves other Daemons alone.
  const replaced = replaceTerminalCommands(both, "d2", [{ paneId: "p3", command: "node" }]);
  expect(terminalCommandsByPane(replaced.terminalCommands)).toEqual({ p1: "cargo", p3: "node" });
  const cleared = replaceTerminalCommands(replaced, "d1", []);
  expect(cleared.terminalCommands).toEqual({ d2: { p3: "node" } });
  // Servers without the feature omit the field.
  expect(projectionFromSnapshot(snapshot).terminalCommands).toEqual({});
});

test("each Daemon's Terminal directory report replaces its previous one", () => {
  const state = projectionFromSnapshot({
    ...snapshot,
    terminalDirectories: [{ daemonId: "d1", directories: [{ paneId: "p1", directory: "~" }] }],
  });
  const both = replaceTerminalDirectories(state, "d2", [{ paneId: "p2", directory: "/srv" }]);
  expect(terminalDirectoriesByPane(both.terminalDirectories)).toEqual({ p1: "~", p2: "/srv" });
  const cleared = replaceTerminalDirectories(both, "d1", []);
  expect(cleared.terminalDirectories).toEqual({ d2: { p2: "/srv" } });
  // Servers without the feature omit the field.
  expect(projectionFromSnapshot(snapshot).terminalDirectories).toEqual({});
});

test("public Agent status preserves the last sealed background task report", () => {
  const paneId = "pane";
  const task = { id: "background", kind: "local_bash", description: "running tests" };
  const state = updateAgentStatus(projectionFromSnapshot(snapshot), {
    paneId,
    state: "idle",
    pendingQuestion: false,
    read: false,
    backgroundTasks: [task],
  });
  const updated = updateAgentStatus(state, {
    paneId,
    state: "completed",
    pendingQuestion: false,
    read: false,
  });
  expect(updated.agentStatuses[paneId]?.backgroundTasks).toEqual([task]);
  const refreshed = replaceAgentStatuses(updated, [
    { paneId, state: "running", pendingQuestion: false, read: false },
  ]);
  expect(refreshed.agentStatuses[paneId]?.backgroundTasks).toEqual([task]);
  const ended = updateAgentStatus(refreshed, {
    paneId,
    state: "completed",
    pendingQuestion: false,
    read: false,
    backgroundTasks: [],
  });
  expect(ended.agentStatuses[paneId]?.backgroundTasks).toEqual([]);
});
