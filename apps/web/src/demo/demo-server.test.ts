// @vitest-environment jsdom
import { expect, test } from "vitest";
import type { MutationCommand } from "../generated/v3-mutation.schema";
import { applyBatch, type Projection, projectionFromSnapshot } from "../model";
import type { ProjectionSync } from "../projection-sync";
import {
  fixtureSnapshot,
  fixtureTab,
  fixtureWorkspace,
  P1,
  P2,
  P3,
  T1,
  T2,
  terminalPane,
  W1,
  W2,
} from "../workspace-shell/test-harness";
import { demoMutationServer } from "./demo-server";

test("a Pane closed before its Tab moved away reopens in the Tab where it is now", async () => {
  const split = fixtureTab(T1, W1, [terminalPane(P1), terminalPane(P2)]);
  const other = fixtureTab(T2, W2, [terminalPane(P3)]);
  let state: Projection = projectionFromSnapshot(
    fixtureSnapshot(
      [fixtureWorkspace(W1, "A", [split]), fixtureWorkspace(W2, "B", [other])],
      [split, other],
    ),
  );
  const sync = {
    get: () => state,
    apply: (batch) => {
      state = applyBatch(state, batch);
    },
  } as Pick<ProjectionSync, "get" | "apply"> as ProjectionSync;
  const server = demoMutationServer(sync);
  const send = (mutationId: string, command: MutationCommand) =>
    server.mutate({ clientId: "client", mutationId, command, preconditions: [] });

  await send("close", { type: "tabClosePane", tabId: T1, paneId: P2 });
  await send("move", {
    type: "tabMoveToWorkspace",
    workspaceId: W1,
    tabId: T1,
    targetWorkspaceId: W2,
    position: 1,
  });
  expect(state.workspaces[W1]).toBeUndefined();
  expect(await send("restore", { type: "closedItemRestore", closedItemId: "close" })).toMatchObject(
    { status: "applied" },
  );
  expect(state.workspaces[W2]?.tabIds).toEqual([T2, T1]);
  expect(Object.keys(state.tabs[T1]?.panes ?? {}).sort()).toEqual([P1, P2].sort());
});
