// @vitest-environment jsdom
import { afterEach, beforeEach, expect, type MockInstance, test, vi } from "vitest";
import * as telemetry from "../telemetry";
import {
  agentPane,
  button,
  click,
  find,
  fixtureSnapshot,
  fixtureTab,
  fixtureWorkspace,
  mountApp,
  P1,
  P2,
  stubBrowser,
  stubServer,
  T1,
  terminalPane,
  until,
  W1,
} from "./test-harness";

const surface = vi.hoisted(() => ({ fails: true }));
// The Agent surface fails the way the original subagent track did without its sheet host.
vi.mock("../components/agent-surface", () => ({
  AgentSurface: () => {
    if (surface.fails) throw new Error("Invariant failed: SheetPaneHostProvider is required");
    const element = document.createElement("div");
    element.dataset.testid = "agent-surface";
    return element;
  },
}));
vi.mock("../components/terminal-surface", () => ({
  // A view: the Pane mounts it in a view island.
  TerminalSurface: () => {
    const element = document.createElement("div");
    element.dataset.testid = "terminal-surface";
    return element;
  },
}));

let unmount = async () => {};
let recorded: MockInstance<typeof telemetry.recordTelemetry>;
beforeEach(async () => {
  vi.clearAllMocks();
  stubBrowser();
  // Keeps any report of the failure out of the test output.
  vi.spyOn(console, "error").mockImplementation(() => {});
  recorded = vi.spyOn(telemetry, "recordTelemetry");
  surface.fails = true;
  window.history.replaceState(null, "", "/");
  const tab = fixtureTab(T1, W1, [agentPane(P1), terminalPane(P2)], "Tab 1");
  stubServer({
    snapshot: fixtureSnapshot([fixtureWorkspace(W1, "Workspace A", [tab])], [tab]),
  });
  ({ unmount } = await mountApp());
});
afterEach(async () => {
  await unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("a Pane surface that fails to render takes down only its own Pane", async () => {
  await until(
    () => document.querySelector(`[data-pane-id="${P1}"] [data-pane-render-error]`) !== null,
  );
  const failed = find(`[data-pane-id="${P1}"] [data-pane-render-error]`);
  expect(failed.getAttribute("role")).toBe("alert");
  expect(failed.textContent).toContain("이 패널을 표시하지 못했습니다");
  expect(failed.textContent).toContain("Invariant failed: SheetPaneHostProvider is required");
  // The other Pane, the Tab and the failed Pane's own controls keep working.
  await until(() => document.querySelector('[data-testid="terminal-surface"]') !== null);
  expect(find(".tab-list").textContent).toContain("Tab 1");
  expect(document.querySelector(`[data-pane-id="${P1}"] [aria-label="패널 닫기"]`)).not.toBeNull();
  // Grouped by where it failed, never by its message.
  const reports = recorded.mock.calls.filter(([name]) => name === "client.error");
  expect(reports).toHaveLength(1);
  expect(reports[0]?.[1]?.tags).toMatchObject({
    type: "render",
    scope: "pane",
    surface: "rootAgent",
    kind: "Error",
  });
  expect(JSON.stringify(reports)).not.toContain("SheetPaneHostProvider");

  surface.fails = false;
  await click(button("다시 시도"));
  await until(() => document.querySelector('[data-testid="agent-surface"]') !== null);
  expect(document.querySelector("[data-pane-render-error]")).toBeNull();
});
