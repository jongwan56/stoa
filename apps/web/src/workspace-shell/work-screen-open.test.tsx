// @vitest-environment jsdom

import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ApiError, api, type MutationReceipt } from "../api";
import type { MutationCommand } from "../generated/v3-mutation.schema";
import { act } from "../test-support/act";
import {
  agentPane,
  controlSocket,
  type FixturePane,
  find,
  fixtureSnapshot,
  fixtureTab,
  fixtureWorkspace,
  mountApp,
  P1,
  P2,
  required,
  settle,
  stubBrowser,
  stubServer,
  T1,
  until,
  W1,
} from "./test-harness";

type OpenWorkScreen = (target: unknown, cwd: string) => Promise<void>;
const surfaces = vi.hoisted(() => new Map<string, OpenWorkScreen>());
const agentActions = vi.hoisted(
  () => new Map<string, { close?: () => Promise<void>; replace?: OpenWorkScreen }>(),
);
// The surfaces hand their work-screen requests to the test.
vi.mock("../components/agent-surface", () => ({
  AgentSurface: ({
    paneId,
    onOpenWorkScreen,
    onClose,
    onReplaceWithDraft,
  }: {
    paneId: string;
    onOpenWorkScreen: OpenWorkScreen;
    onClose?: () => Promise<void>;
    onReplaceWithDraft?: OpenWorkScreen;
  }) => {
    surfaces.set(paneId, onOpenWorkScreen);
    agentActions.set(paneId, { close: onClose, replace: onReplaceWithDraft });
    return document.createElement("div");
  },
}));
vi.mock("../components/agent-work-surface", () => ({
  AgentWorkSurface: ({ paneId, onOpen }: { paneId: string; onOpen: OpenWorkScreen }) => {
    surfaces.set(paneId, onOpen);
    return document.createElement("div");
  },
}));

const readme = { kind: "file", path: "/repo/README.md" };
const filePane: FixturePane = {
  id: P2,
  content: {
    type: "work",
    provider: "codex",
    sourcePaneId: P1,
    cwd: "/repo",
    target: readme,
  },
};
const tab = fixtureTab(T1, W1, [agentPane(P1), filePane], "Tab 1");

let unmount = async () => {};
beforeEach(async () => {
  vi.clearAllMocks();
  surfaces.clear();
  agentActions.clear();
  stubBrowser();
  window.history.replaceState(null, "", "/");
  stubServer({
    snapshot: fixtureSnapshot([fixtureWorkspace(W1, "Workspace", [tab])], [tab]),
  });
  ({ unmount } = await mountApp());
  await until(() => surfaces.has(P1) && surfaces.has(P2));
});
afterEach(async () => {
  await unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const open = (target: unknown, cwd = "/repo", paneId = P1) =>
  required(surfaces.get(paneId))(target, cwd);
const focused = (paneId: string) =>
  find(`[data-pane-id="${paneId}"]`).classList.contains("focused");
function sentCommands() {
  return vi.mocked(api.mutate).mock.calls.map(([request]) => request.command);
}

test("a work screen that is already open takes focus instead of opening again", async () => {
  expect(focused(P1)).toBe(true);
  await act(async () => open({ kind: "file", path: "/repo/README.md" }));
  await settle();
  expect(focused(P2)).toBe(true);
  expect(api.mutate).not.toHaveBeenCalled();

  // The same file from another directory or source Pane is a different work screen.
  await act(async () => open(readme, "/elsewhere"));
  await act(async () => open(readme, "/repo", P2));
  expect(sentCommands()).toMatchObject([
    { type: "tabOpenWorkPane", sourcePaneId: P1, besidePaneId: P1, cwd: "/elsewhere" },
    { type: "tabOpenWorkPane", sourcePaneId: P2, besidePaneId: P2, cwd: "/repo" },
  ]);
});

test("repeated requests while a work screen opens send one command, then focus its Pane", async () => {
  let deliver: (receipt: MutationReceipt) => void = () => {};
  vi.mocked(api.mutate).mockImplementationOnce(
    () =>
      new Promise<MutationReceipt>((resolve) => {
        deliver = resolve;
      }),
  );
  const files = { kind: "files", path: "/repo" };
  let first: Promise<void> = Promise.resolve();
  let second: Promise<void> = Promise.resolve();
  await act(async () => {
    first = open(files);
    second = open(files);
  });
  await settle();
  expect(api.mutate).toHaveBeenCalledTimes(1);
  const [request] = required(vi.mocked(api.mutate).mock.calls[0]);
  const command = request.command as Extract<MutationCommand, { type: "tabOpenWorkPane" }>;
  expect(command).toEqual({
    type: "tabOpenWorkPane",
    tabId: T1,
    sourcePaneId: P1,
    besidePaneId: P1,
    paneId: expect.any(String),
    cwd: "/repo",
    target: files,
  });
  expect(request.preconditions).toEqual([
    { aggregate: { type: "tab", id: T1 }, expectedRevision: 0 },
  ]);

  // The Server applies it and the projection shows the new Pane beside its source.
  const opened = fixtureTab(
    T1,
    W1,
    [
      agentPane(P1),
      filePane,
      {
        id: command.paneId,
        content: {
          type: "work",
          provider: "codex",
          sourcePaneId: P1,
          cwd: "/repo",
          target: files,
        },
      },
    ],
    "Tab 1",
  );
  await act(async () => {
    deliver({ status: "applied", sequence: 2, revisions: [] });
    controlSocket().receive({
      type: "changeBatch",
      batch: {
        sequence: 2,
        changes: [
          {
            operation: "replace",
            aggregate: { type: "tab", id: T1 },
            revision: 1,
            value: { type: "tab", value: { ...opened, revision: 1 } },
          },
        ],
      },
    });
    await Promise.all([first, second]);
  });
  await settle();
  expect(api.mutate).toHaveBeenCalledTimes(1);
  expect(focused(command.paneId)).toBe(true);

  // Once open, the same request focuses that Pane.
  await act(async () => open(files));
  expect(api.mutate).toHaveBeenCalledTimes(1);
});

test("an agent's /exit closes its Pane and /clear focuses the draft put in its place", async () => {
  const agent = required(agentActions.get(P1));
  await act(async () => required(agent.close)());
  const draft = {
    kind: "draft",
    draftId: "fresh",
    newAgent: true,
    setup: { provider: "codex", cwd: "/repo" },
    attachments: [],
  };
  let deliver: (receipt: MutationReceipt) => void = () => {};
  vi.mocked(api.mutate).mockImplementationOnce(
    () =>
      new Promise<MutationReceipt>((resolve) => {
        deliver = resolve;
      }),
  );
  let replacing: Promise<void> = Promise.resolve();
  await act(async () => {
    replacing = required(agent.replace)(draft, "/repo");
  });
  await settle();
  const [close, replace] = vi.mocked(api.mutate).mock.calls.map(([request]) => request);
  expect(close).toMatchObject({
    command: { type: "tabClosePane", tabId: T1, paneId: P1 },
    preconditions: [{ aggregate: { type: "tab", id: T1 }, expectedRevision: 0 }],
  });
  const command = required(replace).command as Extract<
    MutationCommand,
    { type: "tabReplaceRootAgentWithDraft" }
  >;
  expect(command).toEqual({
    type: "tabReplaceRootAgentWithDraft",
    tabId: T1,
    paneId: P1,
    newPaneId: expect.any(String),
    cwd: "/repo",
    target: draft,
  });

  // The Server puts the draft where the agent was.
  const cleared = fixtureTab(
    T1,
    W1,
    [
      {
        id: command.newPaneId,
        content: {
          type: "work",
          provider: "codex",
          sourcePaneId: P1,
          cwd: "/repo",
          target: draft,
        },
      },
      filePane,
    ],
    "Tab 1",
  );
  await act(async () => {
    deliver({ status: "applied", sequence: 2, revisions: [] });
    controlSocket().receive({
      type: "changeBatch",
      batch: {
        sequence: 2,
        changes: [
          {
            operation: "replace",
            aggregate: { type: "tab", id: T1 },
            revision: 1,
            value: { type: "tab", value: { ...cleared, revision: 1 } },
          },
        ],
      },
    });
    await replacing;
  });
  await settle();
  expect(focused(command.newPaneId)).toBe(true);
});

test("a draft for a new Workspace names that Workspace and Tab in its command", async () => {
  const draft = { kind: "draft", draftId: "draft-1", placement: "workspace", attachments: [] };
  await act(async () => open(draft));
  await act(async () => open({ kind: "draft", draftId: "draft-2", attachments: [] }));
  const [inWorkspace, beside] = sentCommands();
  expect(inWorkspace).toMatchObject({
    type: "tabOpenWorkPane",
    target: draft,
    newWorkspaceId: expect.any(String),
    newTabId: expect.any(String),
  });
  expect(beside).not.toHaveProperty("newWorkspaceId");
  expect(beside).not.toHaveProperty("newTabId");
});

test("a failed request rejects, reports the error and can be tried again", async () => {
  vi.mocked(api.mutate).mockRejectedValueOnce(new ApiError("열 수 없습니다.", 400));
  const files = { kind: "files", path: "/repo" };
  let failure: unknown;
  await act(async () => {
    await open(files).catch((reason: unknown) => {
      failure = reason;
    });
  });
  await settle();
  expect(failure).toBeInstanceOf(ApiError);
  expect(find('[data-slot="mutation-error"]').textContent).toContain("열 수 없습니다.");
  await act(async () => open(files));
  expect(api.mutate).toHaveBeenCalledTimes(2);
});
