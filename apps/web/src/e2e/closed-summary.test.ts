import { expect, test } from "vitest";
import type { IdentityView } from "../generated/v3-http-api.schema";
import { projectionFromSnapshot } from "../model";
import {
  agentPane,
  fixtureSnapshot,
  fixtureTab,
  fixtureWorkspace,
  P1,
  P2,
  T1,
  W1,
} from "../workspace-shell/test-harness";
import { closedSummary, closingPaneIds } from "./closed-summary";

const child = "projection";
const retained = "git";
const side = fixtureTab(T1, W1, [
  agentPane(P1),
  {
    id: child,
    content: {
      type: "subagentProjection",
      parentPaneId: P1,
      provider: "codex",
      providerSubagentId: "child",
    },
  },
  { id: retained, content: { type: "git", path: "/private/git" } },
]);
const projection = projectionFromSnapshot(
  fixtureSnapshot([fixtureWorkspace(W1, "Workspace", [side])], [side]),
);
const identity = (id: string, title: string, description: string): IdentityView => ({
  id,
  title,
  description,
  revision: 0,
});
const identities = [
  identity(W1, "Renovation", "Workspace search terms"),
  identity(T1, "Deploy", "Tab search terms"),
  identity(P1, "Main session", "Agent search terms"),
];

test("clearing a Root Agent captures only that conversation and its projections", () => {
  const command = {
    type: "tabReplaceRootAgentWithDraft" as const,
    tabId: T1,
    paneId: P1,
    newPaneId: P2,
    cwd: "/private/cwd",
    target: {},
  };
  expect(closingPaneIds(projection, command)).toEqual([P1, child]);
  const summary = closedSummary(projection, command, identities, { [P1]: "/private/cwd" });
  expect(summary).toMatchObject({
    kind: "pane",
    name: "Main session",
    tabName: "Deploy",
    paneCount: 2,
    tabCount: 1,
    pane: { kind: "agent", provider: "codex" },
    description: "Agent search terms",
    paths: ["/private/cwd"],
  });
  expect(summary.parts).toHaveLength(1);
});

test("workspace summaries retain searchable descriptions", () => {
  const summary = closedSummary(
    projection,
    { type: "workspaceDelete", workspaceId: W1 },
    identities,
    { [P1]: "/private/cwd" },
  );
  expect(summary).toMatchObject({
    kind: "workspace",
    name: "Renovation",
    tabCount: 1,
    paneCount: 3,
    description: "Workspace search terms",
    paths: ["/private/cwd", "/private/git"],
  });
  expect(summary.parts).toHaveLength(4);
  expect(summary.parts).toContainEqual({ name: "Deploy", description: "Tab search terms" });
  expect(summary.parts).toContainEqual({ name: "Main session", description: "Agent search terms" });
});
