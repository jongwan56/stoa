import { describe, expect, test } from "vitest";
import { navigationPaneOrder, paneLocation, resolveFocusTarget } from "./focus-target";
import type { BootstrapSnapshot } from "./generated/v3-bootstrap.schema";
import { projectionFromSnapshot } from "./model";

const workspaceId = "workspace-1";
const tabId = "tab-1";
const firstPaneId = "pane-1";
const secondPaneId = "pane-2";

const projection = projectionFromSnapshot({
  sequence: 1,
  workspaceIndex: { revision: 0, workspaceIds: [workspaceId] },
  daemons: [
    {
      id: "daemon-1",
      name: "Host",
      revision: 0,
      status: "online",
    },
  ],
  workspaces: [
    {
      id: workspaceId,
      daemonId: "daemon-1",
      name: "Workspace",
      revision: 0,
      tabIds: [tabId],
    },
  ],
  tabs: [
    {
      id: tabId,
      workspaceId,
      name: "Terminal",
      revision: 0,
      layout: {
        type: "split",
        axis: "horizontal",
        ratio: 5000,
        first: { type: "leaf", paneId: firstPaneId },
        second: { type: "leaf", paneId: secondPaneId },
      },
      panes: {
        [firstPaneId]: { id: firstPaneId, content: { type: "terminal" } },
        [secondPaneId]: { id: secondPaneId, content: { type: "terminal" } },
      },
    },
  ],
} satisfies BootstrapSnapshot);

describe("focus target resolution", () => {
  test("resolves the exact workspace, tab, and pane created by this client", () => {
    expect(resolveFocusTarget(projection, { workspaceId, tabId, paneId: secondPaneId })).toEqual({
      workspaceId,
      tabId,
      paneId: secondPaneId,
    });
  });

  test("chooses the first pane when the target only identifies the tab", () => {
    expect(resolveFocusTarget(projection, { tabId })).toEqual({
      workspaceId,
      tabId,
      paneId: firstPaneId,
    });
  });

  test("resolves pane-only events and waits for incomplete projections", () => {
    expect(resolveFocusTarget(projection, { paneId: secondPaneId })).toEqual({
      workspaceId,
      tabId,
      paneId: secondPaneId,
    });
    expect(resolveFocusTarget(projection, { tabId: "missing", paneId: secondPaneId })).toBeNull();
    expect(resolveFocusTarget(projection, { paneId: "missing" })).toBeNull();
  });

  test("names a Pane by its Workspace and Tab", () => {
    expect(paneLocation(projection, secondPaneId)).toBe("Workspace › 터미널");
    expect(paneLocation(projection, "missing")).toBeNull();
    // With the rail's titles, as the user sees them there.
    const titles: Record<string, string> = { [workspaceId]: "AI 제목", [tabId]: "탭 제목" };
    const titleFor = (id: string, fallback: string) => titles[id] ?? fallback;
    expect(paneLocation(projection, secondPaneId, titleFor)).toBe("AI 제목 › 탭 제목");
  });
});

test("lists every Pane in navigation order", () => {
  expect(navigationPaneOrder(projection)).toEqual([firstPaneId, secondPaneId]);
});
