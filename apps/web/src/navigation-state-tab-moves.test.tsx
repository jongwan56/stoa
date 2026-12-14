// @vitest-environment jsdom
// Moving Tabs between the Workspaces of a Host: from a Tab's menu, by dragging its row in the
// sidebar, or by carrying it from the Tab strip to the sidebar.

import { expect, test, vi } from "vitest";
import { ApiError, api } from "./api";
import { PROTOCOL_MAJOR } from "./generated/protocol";
import type { AggregateChange } from "./generated/v3-server-message.schema";
import { act } from "./test-support/act";
import {
  clickAnywhere,
  container,
  controlSocket,
  dispatchPointer,
  installAppHarness,
  required,
  settle,
} from "./test-support/app-harness";

// vi.mock calls are hoisted above the imports, so they take the shared factories from vi.hoisted.
const fixture = await vi.hoisted(() => import("./test-support/app-fixture"));
vi.mock("./browser-storage", fixture.mockBrowserStorage);
vi.mock("./versions", fixture.mockVersions);
vi.mock("./generated/protocol-validators", fixture.mockProtocolValidators);
vi.mock("./api", fixture.mockApi);
vi.mock("./agent-direct", fixture.mockAgentDirect);

installAppHarness();

/**
 * Lays the rail out: Workspace A (w1) with Tab 1 and Tab 2 from y 0 to 120, Workspace B (w2)
 * with Tab 3 from y 140 to 220, and the new Workspace row from y 300; the Tab strip's capsules run
 * along y 4 to 40 from x 300.
 */
function layOut() {
  const box = (left: number, top: number, width: number, height: number) => ({
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON() {},
  });
  const rows: Record<string, [number, number]> = {
    w1: [0, 120],
    t1: [28, 68],
    t2: [68, 108],
    w2: [140, 220],
    t3: [168, 208],
  };
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (
    this: HTMLElement,
  ) {
    const id = this.closest<HTMLElement>("[data-sortable-id]")?.dataset.sortableId ?? "";
    if (this.closest(".tab-list"))
      return box(300 + Math.max(0, ["t1", "t2"].indexOf(id)) * 150, 4, 150, 36);
    if (!this.closest(".workspace-sidebar")) return box(0, 0, 800, 600);
    if (this.matches("[data-tab-drop-new]")) return box(0, 300, 240, 36);
    const row = this.matches(".workspace-tree") ? undefined : rows[id];
    return row ? box(0, row[0], 240, row[1] - row[0]) : box(0, 0, 240, 600);
  });
}

/** The Server's batch for Tab 1 moved from Workspace A to the end of `to`, a Workspace that holds
 * only Tab 3 or does not exist yet. */
function movedBatch(to: string, sequence: number) {
  const workspace = (id: string, name: string, tabIds: string[]): AggregateChange => ({
    operation: "replace",
    aggregate: { type: "workspace", id },
    revision: 1,
    value: { type: "workspace", value: { id, daemonId: "d1", name, revision: 1, tabIds } },
  });
  const changes: AggregateChange[] = [
    workspace("w1", "Workspace A", ["t2"]),
    workspace(to, to === "w2" ? "Workspace B" : "Workspace 1", to === "w2" ? ["t3", "t1"] : ["t1"]),
    {
      operation: "replace",
      aggregate: { type: "tab", id: "t1" },
      revision: 1,
      value: {
        type: "tab",
        value: {
          id: "t1",
          workspaceId: to,
          name: "Tab 1",
          revision: 1,
          layout: { type: "leaf", paneId: "p1" },
          panes: { p1: { id: "p1", content: { type: "rootAgent", provider: "codex" } } },
        },
      },
    },
  ];
  if (to !== "w2")
    changes.push({
      operation: "replace",
      aggregate: { type: "workspaceIndex" },
      revision: 1,
      value: { type: "workspaceIndex", value: { revision: 1, workspaceIds: ["w1", "w2", to] } },
    });
  return { type: "changeBatch" as const, batch: { sequence, changes } };
}

const rail = (selector: string) =>
  required(container.querySelector<HTMLElement>(`.workspace-sidebar ${selector}`));

/** Drags from `from` by a short move to lift the row, then to each point, and lets go. */
async function drag(
  handle: HTMLElement,
  from: [number, number],
  to: [number, number],
  beforeRelease?: () => void,
) {
  await act(async () => {
    dispatchPointer(handle, "pointerdown", { button: 0, clientX: from[0], clientY: from[1] });
    dispatchPointer(document, "pointermove", { clientX: from[0], clientY: from[1] + 10 });
    dispatchPointer(document, "pointermove", { clientX: to[0], clientY: to[1] });
  });
  await settle();
  beforeRelease?.();
  await act(async () => dispatchPointer(document, "pointerup", { clientX: to[0], clientY: to[1] }));
  await settle();
}

const tabsOf = (workspaceId: string) =>
  [
    ...rail(`[data-sortable-id="${workspaceId}"]`).querySelectorAll<HTMLElement>(
      "[data-tab-drop-list] > [data-sortable-id]",
    ),
  ].map((row) => row.dataset.sortableId);

const moved = (tabId: string, position: number) => ({
  type: "tabMoveToWorkspace",
  workspaceId: "w1",
  tabId,
  targetWorkspaceId: "w2",
  position,
});

test("a Tab's menu moves it to the end of another Workspace or into a new one", async () => {
  await clickAnywhere(
    '.workspace-sidebar [data-tab-id="t2"] > .tree-item [aria-label="Tab 2 메뉴"]',
  );
  await clickAnywhere('[data-testid="item-command-move-to-workspace"]');
  const choices = required(
    document.querySelector('[data-slot="dropdown-menu-sub-content"][data-open]'),
  );
  expect(
    [...choices.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent?.trim()),
  ).toEqual(["Workspace B", "새 워크스페이스"]);
  await clickAnywhere('[data-testid="item-command-move-to-w2"]');
  expect(api.mutate).toHaveBeenLastCalledWith(
    expect.objectContaining({
      command: moved("t2", 1),
      preconditions: [
        { aggregate: { type: "workspace", id: "w1" }, expectedRevision: 0 },
        { aggregate: { type: "tab", id: "t2" }, expectedRevision: 0 },
        { aggregate: { type: "workspace", id: "w2" }, expectedRevision: 0 },
      ],
    }),
  );

  await clickAnywhere(
    '.workspace-sidebar [data-tab-id="t2"] > .tree-item [aria-label="Tab 2 메뉴"]',
  );
  await clickAnywhere('[data-testid="item-command-move-to-workspace"]');
  await clickAnywhere('[data-testid="item-command-move-to-new-workspace"]');
  expect(api.mutate).toHaveBeenLastCalledWith(
    expect.objectContaining({
      command: {
        type: "tabMoveToNewWorkspace",
        workspaceId: "w1",
        tabId: "t2",
        newWorkspaceId: expect.any(String),
        name: "Workspace 1",
      },
      preconditions: [
        { aggregate: { type: "workspace", id: "w1" }, expectedRevision: 0 },
        { aggregate: { type: "tab", id: "t2" }, expectedRevision: 0 },
        { aggregate: { type: "workspaceIndex" }, expectedRevision: 0 },
      ],
    }),
  );
});

test("a Tab row dragged in the sidebar lands where the line marks it in another Workspace", async () => {
  layOut();
  let finish: (() => void) | undefined;
  vi.mocked(api.mutate).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ status: "applied", sequence: 1, revisions: [] });
      }),
  );
  await drag(rail('[data-tab-id="t2"] > .tree-item > .tree-target'), [50, 80], [50, 150], () => {
    expect(rail('[data-sortable-id="w2"] .workspace-heading').dataset.tabDropTarget).toBe("true");
    expect(rail('[data-sortable-id="t3"]').className).toContain("tab-drop-before");
    expect(rail("[data-tab-drop-new]").dataset.tabDropTarget).toBeUndefined();
  });
  expect(api.mutate).toHaveBeenLastCalledWith(expect.objectContaining({ command: moved("t2", 0) }));
  // The Tab shows in its new place until the Server answers.
  expect(tabsOf("w1")).toEqual(["t1"]);
  expect(tabsOf("w2")).toEqual(["t2", "t3"]);
  expect(container.querySelector("[data-tab-drop-new]")).toBeNull();
  await act(async () => finish?.());
  await settle();
  expect(tabsOf("w1")).toEqual(["t1", "t2"]);

  await drag(rail('[data-tab-id="t2"] > .tree-item > .tree-target'), [50, 80], [50, 310], () =>
    expect(rail("[data-tab-drop-new]").dataset.tabDropTarget).toBe("true"),
  );
  expect(vi.mocked(api.mutate).mock.lastCall?.[0].command).toMatchObject({
    type: "tabMoveToNewWorkspace",
    workspaceId: "w1",
    tabId: "t2",
  });
});

test("a Tab carried from the strip to the sidebar moves there and the window follows it", async () => {
  layOut();
  const control = controlSocket();
  vi.mocked(api.mutate).mockImplementationOnce(async () => {
    const replace = (id: string, tabIds: string[]): AggregateChange => ({
      operation: "replace",
      aggregate: { type: "workspace", id },
      revision: 1,
      value: {
        type: "workspace",
        value: {
          id,
          daemonId: "d1",
          name: id === "w1" ? "Workspace A" : "Workspace B",
          revision: 1,
          tabIds,
        },
      },
    });
    await control.receive({
      type: "changeBatch",
      batch: {
        sequence: 2,
        changes: [
          replace("w1", ["t2"]),
          replace("w2", ["t3", "t1"]),
          {
            operation: "replace",
            aggregate: { type: "tab", id: "t1" },
            revision: 1,
            value: {
              type: "tab",
              value: {
                id: "t1",
                workspaceId: "w2",
                name: "Tab 1",
                revision: 1,
                layout: { type: "leaf", paneId: "p1" },
                panes: { p1: { id: "p1", content: { type: "rootAgent", provider: "codex" } } },
              },
            },
          },
        ],
      },
    });
    return { status: "applied", sequence: 2, revisions: [] };
  });
  const capsule = required(
    container.querySelector<HTMLElement>('.tab-item[data-sortable-id="t1"] [role="tab"]'),
  );
  await drag(capsule, [310, 20], [50, 200], () =>
    expect(rail('[data-sortable-id="t3"]').className).toContain("tab-drop-after"),
  );
  expect(api.mutate).toHaveBeenLastCalledWith(
    expect.objectContaining({ command: { ...moved("t1", 1) } }),
  );
  await settle();
  expect(
    rail('[data-sortable-id="w2"] .workspace-heading .tree-target').getAttribute("aria-current"),
  ).toBe("page");
  expect(required(container.querySelector('.tab-item[data-sortable-id="t1"]')).classList).toContain(
    "active",
  );
});

test.each([
  ["a Tab in the strip", '.tab-item[data-sortable-id="t2"] [role="tab"]', "w1", "t2"],
  [
    "another Workspace",
    '.workspace-sidebar [data-sortable-id="w2"] .workspace-heading .tree-target',
    "w2",
    "t3",
  ],
])(
  "picking %s while the open Tab's move is on its way keeps the window there",
  async (_, pick, workspace, tab) => {
    layOut();
    const control = controlSocket();
    let land: (() => Promise<void>) | undefined;
    vi.mocked(api.mutate).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          land = async () => {
            await control.receive(movedBatch("w2", 2));
            resolve({ status: "applied", sequence: 2, revisions: [] });
          };
        }),
    );
    const capsule = required(
      container.querySelector<HTMLElement>('.tab-item[data-sortable-id="t1"] [role="tab"]'),
    );
    await drag(capsule, [310, 20], [50, 200]);
    // Past the click a drag's own release makes, which the list keeps from the row.
    await new Promise((resolve) => setTimeout(resolve, 60));
    await act(async () => required(container.querySelector<HTMLElement>(pick)).click());
    await act(async () => land?.());
    await settle();
    expect(
      rail(`[data-sortable-id="${workspace}"] .workspace-heading .tree-target`).getAttribute(
        "aria-current",
      ),
    ).toBe("page");
    expect(
      required(container.querySelector(`.tab-item[data-sortable-id="${tab}"]`)).classList,
    ).toContain("active");
  },
);

test("a retried move into a new Workspace follows the Workspace the queued move creates", async () => {
  const control = controlSocket();
  vi.mocked(api.mutate).mockRejectedValueOnce(new ApiError("Unavailable", 503));
  const openMenu = async () => {
    await clickAnywhere(
      '.workspace-sidebar [data-tab-id="t1"] > .tree-item [aria-label="Tab 1 메뉴"]',
    );
    await clickAnywhere('[data-testid="item-command-move-to-workspace"]');
    await clickAnywhere('[data-testid="item-command-move-to-new-workspace"]');
  };
  await openMenu();
  const first = vi.mocked(api.mutate).mock.lastCall?.[0].command;
  if (first?.type !== "tabMoveToNewWorkspace")
    throw new Error("Expected a move to a new Workspace");
  vi.mocked(api.mutate).mockImplementationOnce(async () => {
    await control.receive(movedBatch(first.newWorkspaceId, 2));
    return { status: "applied", sequence: 2, revisions: [] };
  });
  await openMenu();
  expect(vi.mocked(api.mutate).mock.lastCall?.[0].command).toEqual(first);
  await settle();
  expect(
    rail(
      `[data-sortable-id="${first.newWorkspaceId}"] .workspace-heading .tree-target`,
    ).getAttribute("aria-current"),
  ).toBe("page");
});

test("the window follows a move that lands on its automatic retry", async () => {
  layOut();
  const control = controlSocket();
  vi.mocked(api.mutate).mockRejectedValueOnce(new ApiError("Unavailable", 503));
  const capsule = required(
    container.querySelector<HTMLElement>('.tab-item[data-sortable-id="t1"] [role="tab"]'),
  );
  await drag(capsule, [310, 20], [50, 200]);
  expect(
    rail('[data-sortable-id="w1"] .workspace-heading .tree-target').getAttribute("aria-current"),
  ).toBe("page");
  vi.mocked(api.mutate).mockImplementationOnce(async () => {
    await control.receive(movedBatch("w2", 2));
    return { status: "applied", sequence: 2, revisions: [] };
  });
  // Coming online sends what the outbox still holds.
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
  await settle();
  await settle();
  expect(vi.mocked(api.mutate).mock.lastCall?.[0].command).toEqual(moved("t1", 1));
  expect(
    rail('[data-sortable-id="w2"] .workspace-heading .tree-target').getAttribute("aria-current"),
  ).toBe("page");
});
