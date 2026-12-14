// @vitest-environment jsdom

import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act } from "../test-support/act";
import {
  type FixturePane,
  find,
  fixtureSnapshot,
  fixtureTab,
  fixtureWorkspace,
  mountApp,
  P0,
  P1,
  P2,
  stubBrowser,
  stubServer,
  T1,
  until,
  W1,
} from "./test-harness";

/** What each work Pane's surface was last told about its focus. */
const focusedSurfaces = vi.hoisted(() => new Map<string, boolean | undefined>());
// Each work surface records the focus it is given and offers a place to put the cursor.
vi.mock("../components/agent-work-surface", async () => {
  const { effect } = await import("@stoa/view");
  return {
    AgentWorkSurface: ({ paneId, focused }: { paneId: string; focused: () => boolean }) => {
      effect(() => {
        focusedSurfaces.set(paneId, focused());
      });
      const input = document.createElement("input");
      input.setAttribute("aria-label", paneId);
      input.dataset.testid = `surface-${paneId}`;
      return input;
    },
  };
});

const filePane = (id: string, path: string): FixturePane => ({
  id,
  content: {
    type: "work",
    provider: "codex",
    sourcePaneId: P0,
    cwd: "/repo",
    target: { kind: "file", path },
  },
});
const tab = fixtureTab(T1, W1, [filePane(P1, "/repo/a.ts"), filePane(P2, "/repo/b.ts")], "Tab 1");

let unmount = async () => {};
beforeEach(async () => {
  vi.clearAllMocks();
  focusedSurfaces.clear();
  stubBrowser();
  window.history.replaceState(null, "", "/");
  stubServer({
    snapshot: fixtureSnapshot([fixtureWorkspace(W1, "Workspace", [tab])], [tab]),
  });
  ({ unmount } = await mountApp());
  await until(() => focusedSurfaces.has(P1) && focusedSurfaces.has(P2));
});
afterEach(async () => {
  await unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const paneFocused = (paneId: string) =>
  find(`[data-pane-id="${paneId}"]`).classList.contains("focused");

test("only the focused file Pane of a split Tab is told it is focused, and it follows the cursor", async () => {
  const first = paneFocused(P1) ? P1 : P2;
  const second = first === P1 ? P2 : P1;
  expect(Object.fromEntries(focusedSurfaces)).toEqual({ [first]: true, [second]: false });

  await act(async () => find(`[data-testid="surface-${second}"]`).focus());
  await until(() => focusedSurfaces.get(second) === true);
  expect(paneFocused(second)).toBe(true);
  expect(Object.fromEntries(focusedSurfaces)).toEqual({ [first]: false, [second]: true });
});
