import { expect, test } from "vitest";
import { closeNavigation } from "./close-navigation";
import type { Projection } from "./model";
import {
  EMPTY_HISTORY,
  type NavigationLocation,
  pruneHistory,
  validLocation,
  visitLocation,
} from "./navigation-history";

const a = { workspaceId: "w1", tabId: "t1" };
const b = { workspaceId: "w1", tabId: "t2" };
const c = { workspaceId: "w2", tabId: "t3" };
function projection(locations: Extract<NavigationLocation, { workspaceId: string }>[]) {
  const workspaces: Projection["workspaces"] = {};
  const tabs: Projection["tabs"] = {};
  for (const { workspaceId, tabId } of locations) {
    workspaces[workspaceId] ??= {
      id: workspaceId,
      name: workspaceId,
      revision: 0,
      daemonId: "d1",
      tabIds: [],
    };
    const workspace = workspaces[workspaceId];
    if (tabId) {
      workspace.tabIds.push(tabId);
      tabs[tabId] = {
        id: tabId,
        workspaceId,
        name: tabId,
        revision: 0,
        layout: { type: "leaf", paneId: `${tabId}-pane` },
        panes: { [`${tabId}-pane`]: { id: `${tabId}-pane`, content: { type: "terminal" } } },
      };
    }
  }
  return {
    workspaces,
    tabs,
    workspaceIndex: { revision: 1, workspaceIds: Object.keys(workspaces) },
  } as Projection;
}

test("closed destinations are removed on either side of the cursor and adjacent duplicates collapse", () => {
  const history = { entries: [a, b, a, c, b], index: 3 };
  const pruned = pruneHistory(history, projection([a, c]));
  expect(pruned).toEqual({ entries: [a, c], index: 1 });
  expect(pruneHistory(pruned, projection([a, c]))).toBe(pruned);
  expect(pruneHistory(history, projection([]))).toEqual(EMPTY_HISTORY);
});

test("closing the current destination allows a valid fallback without resurrecting closed Tabs", () => {
  const pruned = pruneHistory({ entries: [a, b, c], index: 1 }, projection([a, c]));
  expect(visitLocation(pruned, a)).toEqual({ entries: [a, c], index: 0 });
});

test("empty Workspaces are valid destinations until they receive a Tab", () => {
  const empty = { workspaceId: "w1", tabId: null };
  expect(validLocation(projection([empty]), empty)).toBe(true);
  expect(validLocation(projection([a]), empty)).toBe(false);
  expect(validLocation(projection([a]), b)).toBe(false);
  expect(validLocation(projection([a]), { workspaceId: "w2", tabId: "t1" })).toBe(false);
});

test("history stays bounded and selecting the current destination preserves Forward", () => {
  let history = EMPTY_HISTORY;
  for (let i = 0; i < 150; i++) {
    history = visitLocation(history, { workspaceId: "w1", tabId: `t${i}` });
  }
  expect(history.entries).toHaveLength(100);
  expect(history.entries[0]?.tabId).toBe("t50");
  expect(history.index).toBe(99);
  const back = { ...history, index: 98 };
  expect(visitLocation(back, { workspaceId: "w1", tabId: "t148" })).toBe(back);
  expect(visitLocation(back, c).entries.at(-1)).toEqual(c);
  expect(visitLocation(back, c).entries.some((entry) => entry.tabId === "t149")).toBe(false);
});

test("closing a Tab prefers its recent sibling on desktop and the previous screen on compact, skipping other Hosts", () => {
  const neighbor = { workspaceId: "w1", tabId: "t4" };
  const remote = { workspaceId: "w3", tabId: "t5" };
  const before = projection([a, b, neighbor, c, remote]);
  const after = projection([a, neighbor, c, remote]);
  for (const state of [before, after]) {
    const host = state.workspaces.w3;
    if (!host) throw new Error("Missing remote Workspace");
    host.daemonId = "d2";
  }
  const history = closeNavigation();
  for (const { workspaceId, tabId } of [a, c, remote, b])
    history.record(before, workspaceId, tabId, `${tabId}-pane`);
  expect(history.afterRemoval(after, "d1", "w1", "t2", false)?.tabId).toBe("t1");
  expect(history.afterRemoval(after, "d1", "w1", "t2", true)?.tabId).toBe("t3");
});
