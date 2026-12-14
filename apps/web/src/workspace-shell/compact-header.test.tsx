// @vitest-environment jsdom

import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act } from "../test-support/act";
import {
  agentPane,
  type FixturePane,
  find,
  fixtureSnapshot,
  fixtureTab,
  fixtureWorkspace,
  mountApp,
  P1,
  P2,
  P3,
  P4,
  settle,
  stubBrowser,
  stubServer,
  T1,
  terminalPane,
  until,
  W1,
} from "./test-harness";

// Lightweight surface stand-ins: jsdom does not host xterm or the Agent stream.
vi.mock("../components/agent-surface", () => ({
  AgentSurface: () => document.createElement("div"),
}));
vi.mock("../components/terminal-surface", () => ({ TerminalSurface: () => null }));
vi.mock("../components/git-surface", () => ({ GitSurface: () => <div /> }));

const subagent: FixturePane = {
  id: P3,
  content: {
    type: "subagentProjection",
    parentPaneId: P1,
    provider: "codex",
    providerSubagentId: "subagent",
  },
};
const git: FixturePane = { id: P4, content: { type: "git", path: "/repo" } };

let unmount = async () => {};
beforeEach(() => {
  vi.clearAllMocks();
  stubBrowser({ compact: true });
  window.history.replaceState(null, "", "/");
  const tab = fixtureTab(T1, W1, [agentPane(P1), terminalPane(P2), subagent, git]);
  stubServer({
    snapshot: fixtureSnapshot([fixtureWorkspace(W1, "Workspace", [tab])], [tab]),
  });
});
afterEach(async () => {
  await unmount();
  delete document.documentElement.dataset.nativePlatform;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mount() {
  ({ unmount } = await mountApp());
  await until(() => document.querySelector(`[data-pane-id="${P1}"]`) !== null);
}
/** The compact header sits in flow on the app's one sheet; nothing floats over a Pane. */
function expectHeaderInFlow() {
  const header = find(".mobile-shell-header");
  expect(header.dataset.overlay).toBeUndefined();
  expect(header.classList).toContain("bg-surface");
  expect(header.className).not.toContain("absolute");
  expect(find(".workspace-page").dataset.headerOverlay).toBeUndefined();
}
async function focusPane(paneId: string) {
  await act(async () =>
    window.dispatchEvent(new CustomEvent("stoa-focus-pane", { detail: { paneId } })),
  );
  await settle();
}

test("the compact header stays in flow above the Pane sheet for every Pane kind", async () => {
  await mount();
  expectHeaderInFlow();
  // The stage continues the header's sheet edge to edge and runs through the bottom safe area.
  const stage = find(".pane-stage");
  expect(stage.className).toContain("bg-surface");
  expect(stage.className).not.toContain("rounded-t-xl");
  expect(stage.className).toContain("pb-[env(safe-area-inset-bottom)]");
  for (const paneId of [P2, P3, P4, P1]) {
    await focusPane(paneId);
    expectHeaderInFlow();
  }
});

test.each(["macos", "windows", "android"])(
  "on the %s shell the compact header stays in flow",
  async (platform) => {
    document.documentElement.dataset.nativePlatform = platform;
    await mount();
    expectHeaderInFlow();
  },
);
