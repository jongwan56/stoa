// @vitest-environment jsdom
// Keyboard shortcuts and the feedback of the commands they send.

import { expect, test, vi } from "vitest";
import { api } from "./api";
import { PROTOCOL_MAJOR } from "./generated/protocol";
import { act } from "./test-support/act";
import { apiFixture } from "./test-support/app-fixture";
import {
  clickAnywhere,
  container,
  controlSocket,
  installAppHarness,
  ready,
  remountApp,
  required,
  settle,
  until,
  view,
} from "./test-support/app-harness";

// vi.mock calls are hoisted above the imports, so they take the shared factories from vi.hoisted.
const fixture = await vi.hoisted(() => import("./test-support/app-fixture"));
vi.mock("./browser-storage", fixture.mockBrowserStorage);
vi.mock("./versions", fixture.mockVersions);
vi.mock("./generated/protocol-validators", fixture.mockProtocolValidators);
vi.mock("./api", fixture.mockApi);
vi.mock("./agent-direct", fixture.mockAgentDirect);

installAppHarness();

async function shortcut(code: string) {
  await act(async () => {
    const target = document.activeElement ?? window;
    target.dispatchEvent(
      new KeyboardEvent("keydown", {
        code: "KeyK",
        key: "k",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    target.dispatchEvent(new KeyboardEvent("keydown", { code, bubbles: true, cancelable: true }));
  });
  await settle();
}

test("basic shortcuts create workspaces/tabs and split or close only the focused Pane", async () => {
  apiFixture.primaryPaneIds = ["p1", "p4"];
  await remountApp();
  await ready("p4");
  const input = required(view().querySelector<HTMLTextAreaElement>('[data-pane-id="p4"] textarea'));
  await act(async () => input.focus());
  for (const [code, expected] of [
    ["Backslash", { type: "tabSplitPane", tabId: "t1", paneId: "p4", axis: "horizontal" }],
    ["Minus", { type: "tabSplitPane", tabId: "t1", paneId: "p4", axis: "vertical" }],
    ["KeyT", { type: "tabCreate", workspaceId: "w1", sourcePaneId: "p4" }],
    ["KeyW", { type: "tabClosePane", tabId: "t1", paneId: "p4" }],
    ["KeyN", { type: "workspaceCreate", daemonId: "d1" }],
  ] as const) {
    await shortcut(code);
    expect(api.mutate).toHaveBeenLastCalledWith(
      expect.objectContaining({ command: expect.objectContaining(expected) }),
    );
  }
  expect(
    vi.mocked(api.mutate).mock.calls.some(([request]) => request.command.type === "tabDelete"),
  ).toBe(false);
});

test("successful closes stay quiet and mutation failures use a floating error notice", async () => {
  await shortcut("KeyW");
  expect(container.textContent).not.toContain("항목을 닫았습니다.");
  expect(document.querySelector('[data-slot="mutation-error"]')).toBeNull();

  vi.mocked(api.mutate).mockResolvedValueOnce({
    status: "rejected",
    code: "test",
    message: "변경하지 못했습니다.",
  });
  await shortcut("KeyT");

  const error = required(document.querySelector<HTMLElement>('[data-slot="mutation-error"]'));
  expect(error.getAttribute("role")).toBe("alert");
  expect(error.closest<HTMLElement>('[data-slot="app-toast-viewport"]')?.className).toContain(
    "fixed",
  );
  expect(error.textContent).toContain("변경하지 못했습니다.");
  await clickAnywhere('[aria-label="오류 알림 닫기"]');
  expect(document.querySelector('[data-slot="mutation-error"]')).toBeNull();
});

test("settings shortcut opens settings and pane shortcuts do not mutate the hidden workspace", async () => {
  await shortcut("Comma");
  expect(window.location.pathname).toBe("/settings");
  vi.mocked(api.mutate).mockClear();
  for (const code of ["KeyW", "KeyT", "Backslash", "Minus"]) await shortcut(code);
  expect(api.mutate).not.toHaveBeenCalled();
});

test("closing the last Pane focuses the adjacent tab without closing the app", async () => {
  await ready("p1");
  // A connected window confirms the close by the batch the Server sends.
  const control = controlSocket();
  await act(async () => {
    control.open();
    control.receive({
      type: "welcome",
      protocolMajor: PROTOCOL_MAJOR,
      sequence: 1,
      oldestReplaySequence: 0,
      capabilities: [],
    });
  });
  vi.mocked(api.mutate).mockResolvedValueOnce({ status: "applied", sequence: 2, revisions: [] });
  await shortcut("KeyW");
  expect(api.mutate).toHaveBeenLastCalledWith(
    expect.objectContaining({ command: { type: "tabClosePane", tabId: "t1", paneId: "p1" } }),
  );
  expect(view().id).toBe("tab-panel-t1");
  await act(async () =>
    controlSocket().receive({
      type: "changeBatch",
      batch: {
        sequence: 2,
        changes: [
          { operation: "delete", aggregate: { type: "tab", id: "t1" } },
          {
            operation: "replace",
            aggregate: { type: "workspace", id: "w1" },
            revision: 1,
            value: {
              type: "workspace",
              value: { id: "w1", daemonId: "d1", name: "Workspace A", revision: 1, tabIds: ["t2"] },
            },
          },
        ],
      },
    }),
  );
  await ready("p2");
  await until(
    () => document.activeElement === view().querySelector('[data-pane-id="p2"] textarea'),
  );
});
