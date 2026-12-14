// @vitest-environment jsdom
// The shell of a registered device: Workspaces start on a Host, appearance stays on the device
// and real use keeps the device registered.

import { afterEach, expect, test, vi } from "vitest";
import { ACCESS_ACTIVITY_INTERVAL_MS } from "./access-activity";
import { api } from "./api";
import { DEVICE_SETTINGS_KEY } from "./browser-storage";
import type { AuthStatus } from "./generated/v3-http-api.schema";
import { NATIVE_DAEMON_SELECTION_EVENT } from "./native-bridge";
import { act } from "./test-support/act";
import {
  container,
  installAppHarness,
  ready,
  remountApp,
  required,
  settle,
  until,
} from "./test-support/app-harness";

// vi.mock calls are hoisted above the imports, so they take the shared factories from vi.hoisted.
const fixture = await vi.hoisted(() => import("./test-support/app-fixture"));
vi.mock("./browser-storage", fixture.mockBrowserStorage);
vi.mock("./versions", fixture.mockVersions);
vi.mock("./generated/protocol-validators", fixture.mockProtocolValidators);
vi.mock("./api", fixture.mockApi);
vi.mock("./agent-direct", fixture.mockAgentDirect);

installAppHarness();

const devices: AuthStatus = {
  authenticated: true,
  device: {
    id: "device-1",
    name: "Laptop",
    kind: "device",
    createdAt: "2026-11-08T14:00:00.000Z",
    lastActiveAt: "2026-11-08T14:00:00.000Z",
    current: true,
    own: true,
    notifyAll: false,
  },
};

const defaultBootstrap = required(vi.mocked(api.bootstrap).getMockImplementation());
const TEAM_DAEMON_ID = "00000000-0000-7000-8000-000000000002";
afterEach(() => {
  vi.mocked(api.bootstrap).mockImplementation(defaultBootstrap);
});

async function mountDevice(multipleDaemons = false) {
  vi.mocked(api.authStatus).mockResolvedValue(devices);
  if (multipleDaemons) {
    const snapshot = await defaultBootstrap();
    vi.mocked(api.bootstrap).mockResolvedValue({
      ...snapshot,
      daemons: [
        ...snapshot.daemons,
        { id: TEAM_DAEMON_ID, name: "Team Mac", revision: 0, status: "online" },
        { id: "d3", name: "Empty Mac", revision: 0, status: "online" },
      ],
      workspaces: snapshot.workspaces.map((workspace) =>
        workspace.id === "w2" ? { ...workspace, daemonId: TEAM_DAEMON_ID } : workspace,
      ),
    });
  }
  await remountApp();
  await ready("p1");
}

function newWorkspaceButton() {
  return required(
    container.querySelector<HTMLButtonElement>('button[aria-label="새 워크스페이스"]'),
  );
}

function lastCommand() {
  return vi.mocked(api.mutate).mock.lastCall?.[0].command;
}

test("a Workspace starts on the device's only Host in one step", async () => {
  await mountDevice();
  vi.mocked(api.mutate).mockClear();
  await act(async () => newWorkspaceButton().click());
  await settle();
  expect(lastCommand()).toEqual(
    expect.objectContaining({ type: "workspaceCreate", daemonId: "d1" }),
  );
});

async function selectDaemon(name: string) {
  await act(async () =>
    required(container.querySelector<HTMLButtonElement>("button.daemon-switcher")).click(),
  );
  await until(() => document.querySelector('[role="menuitemradio"]') !== null);
  const option = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find(
    (item) => item.textContent?.includes(name),
  );
  await act(async () => required(option).click());
  await settle();
}

function rail() {
  return required(container.querySelector(".workspace-sidebar .workspace-list"));
}

test("each Daemon shows its own Workspaces and creates on the selected Daemon", async () => {
  await mountDevice(true);
  vi.mocked(api.mutate).mockClear();
  expect(rail().textContent).toContain("Workspace A");
  expect(rail().textContent).not.toContain("Workspace B");
  expect(rail().textContent).not.toContain("Tab 3");

  await selectDaemon("Team Mac");
  expect(rail().textContent).toContain("Workspace B");
  expect(rail().textContent).toContain("Tab 3");
  expect(rail().textContent).not.toContain("Workspace A");
  expect(api.mutate).not.toHaveBeenCalled();

  await act(async () => newWorkspaceButton().click());
  await settle();
  expect(lastCommand()).toEqual(
    expect.objectContaining({ type: "workspaceCreate", daemonId: TEAM_DAEMON_ID }),
  );
});

test("a Daemon with no Workspaces stays selected after a reload", async () => {
  await mountDevice(true);
  await selectDaemon("Empty Mac");
  expect(rail().querySelectorAll(".workspace-row")).toHaveLength(0);
  expect(container.textContent).toContain("Empty Mac에서 터미널이 열린 첫 탭으로 시작합니다.");
  await remountApp();
  expect(rail().querySelectorAll(".workspace-row")).toHaveLength(0);
  expect(container.querySelector(".daemon-switcher")?.textContent).toContain("Empty Mac");
  await act(async () => newWorkspaceButton().click());
  await settle();
  expect(lastCommand()).toMatchObject({ type: "workspaceCreate", daemonId: "d3" });
});

test("opening a Pane link follows its Daemon and Back returns to the previous one", async () => {
  await mountDevice(true);
  await act(async () =>
    window.dispatchEvent(
      new CustomEvent("stoa-native-deep-link", {
        detail: { url: `${window.location.origin}/open?paneId=p3` },
      }),
    ),
  );
  await settle();
  expect(rail().querySelector("[aria-current=page]")?.textContent).toContain("Workspace B");
  expect(container.querySelector(".daemon-switcher")?.textContent).toContain("Team Mac");
  await act(async () =>
    required(
      container.querySelector<HTMLButtonElement>('.sidebar-brand [aria-label="뒤로가기"]'),
    ).click(),
  );
  expect(rail().querySelector("[aria-current=page]")?.textContent).toContain("Workspace A");
});

test("a same-Server native choice updates this window without a reload", async () => {
  await mountDevice(true);
  await act(async () =>
    window.dispatchEvent(
      new CustomEvent(NATIVE_DAEMON_SELECTION_EVENT, { detail: TEAM_DAEMON_ID }),
    ),
  );
  await settle();
  expect(rail().querySelector("[aria-current=page]")?.textContent).toContain("Workspace B");
});

test("a cross-Server launch opens the chosen Daemon ahead of the saved selection", async () => {
  await mountDevice(true);
  window.history.replaceState(null, "", `/#daemon=${TEAM_DAEMON_ID}`);
  await remountApp();
  expect(rail().querySelector("[aria-current=page]")?.textContent).toContain("Workspace B");
  expect(window.location.hash).toBe("");
});

test("the device keeps its own appearance instead of the Server's", async () => {
  window.localStorage.setItem(
    DEVICE_SETTINGS_KEY,
    JSON.stringify({ theme: "light", terminalFontSize: 18 }),
  );
  await mountDevice();
  expect(document.documentElement.dataset.theme).toBe("light");
  expect(document.documentElement.style.getPropertyValue("--terminal-font-size")).toBe("18px");
});

test("only a person's input keeps the device registered, at most every few minutes", async () => {
  vi.spyOn(performance, "now").mockReturnValue(1_000_000);
  await mountDevice();
  await settle();
  expect(api.accessActivity).not.toHaveBeenCalled();
  await act(async () => window.dispatchEvent(new Event("pointerdown")));
  await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift" })));
  expect(api.accessActivity).toHaveBeenCalledTimes(1);
  expect(api.accessActivity).toHaveBeenLastCalledWith({});
  vi.spyOn(performance, "now").mockReturnValue(1_000_000 + ACCESS_ACTIVITY_INTERVAL_MS);
  await act(async () => window.dispatchEvent(new Event("wheel")));
  expect(api.accessActivity).toHaveBeenCalledTimes(2);
});

test("Back and Forward visit a Daemon with no Workspaces", async () => {
  await mountDevice(true);
  await selectDaemon("Empty Mac");
  const go = async (label: string) => {
    const button = required(
      container.querySelector<HTMLButtonElement>(`.sidebar-brand [aria-label="${label}"]`),
    );
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
    await settle();
  };
  await go("뒤로가기");
  expect(rail().textContent).toContain("Workspace A");
  await go("앞으로가기");
  expect(rail().querySelectorAll(".workspace-row")).toHaveLength(0);
  expect(container.querySelector(".daemon-switcher")?.textContent).toContain("Empty Mac");
});
