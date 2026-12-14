// @vitest-environment jsdom
import { beforeEach, expect, test } from "vitest";
import {
  loadNavigationState,
  NAVIGATION_STORAGE_KEY,
  saveNavigationState,
} from "./navigation-persistence";

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
});

test("a reload keeps this window's selection and a new window uses the last saved selection", () => {
  const state = {
    activeDaemonId: "daemon-2",
    activeWorkspaceId: "workspace-2",
    lastWorkspaceByDaemon: { "daemon-1": "workspace-1", "daemon-2": "workspace-2" },
    lastTabByWorkspace: { "workspace-1": "tab-1", "workspace-2": "tab-2" },
    paneSelection: {
      "tab-2": { paneId: "pane-2", order: ["pane-1", "pane-2"] },
    },
  };
  saveNavigationState(state);

  expect(JSON.parse(window.localStorage.getItem(NAVIGATION_STORAGE_KEY) ?? "null")).toEqual({
    version: 1,
    ...state,
  });
  window.localStorage.setItem(
    NAVIGATION_STORAGE_KEY,
    JSON.stringify({ ...state, version: 1, activeDaemonId: "daemon-1" }),
  );
  expect(loadNavigationState()).toEqual(state);
  window.sessionStorage.clear();
  expect(loadNavigationState().activeDaemonId).toBe("daemon-1");
});

test("reads legacy selections saved before windows tracked the Daemon", () => {
  window.localStorage.setItem(
    NAVIGATION_STORAGE_KEY,
    JSON.stringify({
      version: 1,
      activeWorkspaceId: "workspace-2",
      lastTabByWorkspace: { "workspace-2": "tab-2" },
    }),
  );
  expect(loadNavigationState()).toMatchObject({
    activeDaemonId: null,
    activeWorkspaceId: "workspace-2",
    lastWorkspaceByDaemon: {},
  });
});

test("ignores corrupt, unknown-version, and malformed stored fields", () => {
  window.localStorage.setItem(NAVIGATION_STORAGE_KEY, "not json");
  expect(loadNavigationState()).toEqual({
    activeDaemonId: null,
    activeWorkspaceId: null,
    lastWorkspaceByDaemon: {},
    lastTabByWorkspace: {},
    paneSelection: {},
  });

  window.localStorage.setItem(NAVIGATION_STORAGE_KEY, JSON.stringify({ version: 2 }));
  expect(loadNavigationState()).toEqual({
    activeDaemonId: null,
    activeWorkspaceId: null,
    lastWorkspaceByDaemon: {},
    lastTabByWorkspace: {},
    paneSelection: {},
  });

  window.localStorage.setItem(
    NAVIGATION_STORAGE_KEY,
    JSON.stringify({
      version: 1,
      activeWorkspaceId: 2,
      lastTabByWorkspace: { valid: "tab", invalid: 4 },
      paneSelection: {
        valid: { paneId: "pane", order: ["pane"] },
        invalidPane: { paneId: 3, order: ["pane"] },
        invalidOrder: { paneId: "pane", order: [3] },
      },
    }),
  );
  expect(loadNavigationState()).toEqual({
    activeDaemonId: null,
    activeWorkspaceId: null,
    lastWorkspaceByDaemon: {},
    lastTabByWorkspace: { valid: "tab" },
    paneSelection: { valid: { paneId: "pane", order: ["pane"] } },
  });
});
