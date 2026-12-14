import { expect, test } from "vitest";
import type { Pane, Tab, Workspace } from "./generated/v3-server-message.schema";
import { agentProvider, paneIconKey, paneKindLabel, splitIconKey } from "./pane-kind";
import { workspaceTree, workspaceTreeSummary } from "./workspace-tree";

const leaf = (paneId: string): Tab["layout"] => ({ type: "leaf", paneId });
const split = (
  axis: "horizontal" | "vertical",
  first: Tab["layout"],
  second: Tab["layout"],
): Tab["layout"] => ({ type: "split", axis, ratio: 5000, first, second });

const tab: Tab = {
  id: "t1",
  workspaceId: "w1",
  name: "Mixed",
  revision: 0,
  layout: split("horizontal", leaf("agent"), split("vertical", leaf("terminal"), leaf("git"))),
  panes: {
    // Insertion order differs from the layout on purpose.
    git: { id: "git", content: { type: "git", path: "/repo" } },
    terminal: { id: "terminal", content: { type: "terminal" } },
    agent: { id: "agent", content: { type: "rootAgent", provider: "claude" } },
    orphan: {
      id: "orphan",
      content: {
        type: "subagentProjection",
        parentPaneId: "agent",
        provider: "claude",
        providerSubagentId: "s1",
      },
    },
  },
};
const idle: Tab = {
  id: "t2",
  workspaceId: "w1",
  name: "Idle",
  revision: 0,
  layout: leaf("fresh"),
  panes: { fresh: { id: "fresh", content: { type: "rootAgent", provider: "codex" } } },
};
const workspace: Workspace = {
  id: "w1",
  daemonId: "d1",
  name: "Workspace",
  revision: 0,
  tabIds: ["t1", "missing", "t2"],
};

test("the tree lists every Tab and Pane in layout order with its kind and state", () => {
  const tree = workspaceTree(
    workspace,
    { t1: tab, t2: idle },
    {
      agent: { paneId: "agent", state: "running", pendingQuestion: true },
      fresh: { paneId: "fresh", state: "idle" },
      terminal: { paneId: "terminal", state: "completed" },
    },
    { terminal: "cargo", agent: "node" },
  );

  expect(tree.map((item) => item.tab.id)).toEqual(["t1", "t2"]);
  expect(tree[0]?.panes.map((item) => [item.pane.id, item.kind])).toEqual([
    ["agent", "agent"],
    ["terminal", "terminal"],
    ["git", "git"],
    // A Pane missing from the layout still shows rather than silently disappearing.
    ["orphan", "subagent"],
  ]);
  const [agent, terminal, git] = tree[0]?.panes ?? [];
  expect(agent?.agent).toEqual({
    paneId: "agent",
    state: "running",
    read: undefined,
    pendingQuestion: true,
  });
  // Commands belong to Terminals and Agent states to Agents only.
  expect(agent?.command).toBeNull();
  expect(terminal?.command).toBe("cargo");
  expect(terminal?.agent).toBeNull();
  expect(git?.agent).toBeNull();
  expect(git?.command).toBeNull();
  // An Agent that has not started a turn is listed without a state.
  expect(tree[1]?.panes).toEqual([
    expect.objectContaining({ kind: "agent", agent: null, command: null }),
  ]);
});

test("a Workspace summary counts its Panes, Agent states and running commands", () => {
  const tree = workspaceTree(
    workspace,
    { t1: tab, t2: idle },
    { agent: { paneId: "agent", state: "completed", read: true } },
    { terminal: "vim" },
  );
  expect(workspaceTreeSummary(tree)).toEqual({
    panes: 5,
    agents: [{ paneId: "agent", state: "completed", read: true, pendingQuestion: undefined }],
    commands: 1,
  });
});

test("Pane fallbacks name the kind and the Agent as its Host names it", () => {
  const labels = new Map([
    ["claude", "Claude"],
    ["codex", "Codex"],
    ["grok", "Grok"],
  ]);
  expect(Object.values(tab.panes).map((pane) => paneKindLabel(pane, labels))).toEqual([
    "Git",
    "터미널",
    "Claude",
    "하위 에이전트",
  ]);
  // An Agent no Host reported keeps a readable name.
  expect(
    paneKindLabel({ id: "a", content: { type: "rootAgent", provider: "my-agent" } }, labels),
  ).toBe("my-agent");
  const draft = (target: Record<string, unknown>): Pane => ({
    id: "d",
    content: {
      type: "work",
      sourcePaneId: "a",
      provider: "codex",
      cwd: "/repo",
      target: { kind: "draft", draftId: "d", attachments: [], ...target },
    },
  });
  // A draft from the new-Pane menu is the provider's Agent until its first send; others fork.
  expect(paneKindLabel(draft({ newAgent: true }), labels)).toBe("Codex");
  expect(agentProvider(draft({ newAgent: true }))).toBe("codex");
  expect(paneKindLabel(draft({}), labels)).toBe("Fork");
  expect(agentProvider(draft({}))).toBe("");
  expect(splitIconKey(paneIconKey(draft({ newAgent: true })))).toEqual(["agent", "codex"]);
  expect(splitIconKey(paneIconKey(draft({})))).toEqual(["fork", ""]);
  expect(splitIconKey(paneIconKey(draft({ kind: "file", path: "notes.md" })))).toEqual([
    "file",
    "",
  ]);
  expect(splitIconKey(paneIconKey(draft({ kind: "files" })))).toEqual(["files", ""]);
});
