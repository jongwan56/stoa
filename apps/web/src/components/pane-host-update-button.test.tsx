// @vitest-environment jsdom
import { type Child, mount } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { AgentPaneStatus, Tab } from "../generated/v3-server-message.schema";
import type { Versions } from "../versions";
import { PaneHostUpdateButton } from "./pane-host-update-button";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const act = async (fn: () => unknown) => {
  await fn();
  await tick();
};

let container: HTMLDivElement;
let unmount: (() => void) | undefined;

function render(view: Child) {
  unmount?.();
  unmount = mount(view, container);
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
});

afterEach(() => {
  unmount?.();
  unmount = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const rootAgentPane: Tab["panes"][string] = {
  id: "pane-agent",
  content: { type: "rootAgent", provider: "claude" },
};

const terminalPane: Tab["panes"][string] = {
  id: "pane-term",
  content: { type: "terminal" },
};

const gitPane: Tab["panes"][string] = {
  id: "pane-git",
  content: { type: "git", path: "/repo" },
};

function makeVersions(overrides: Partial<Versions["daemons"][string]> = {}): Versions {
  return {
    server: { version: "0.2.250", commit: "abcdef0" },
    web: { version: "0.2.250", commit: "abcdef0" },
    latestDaemon: { version: "0.2.250", checkedAt: 100 },
    daemons: {
      host: {
        version: "0.2.250",
        update: "current",
        maintenance: null,
        activity: { activeAgents: 2, terminals: 3 },
        hosts: [
          { kind: "agent", generation: 99, targetGeneration: 99, update: "automatic" },
          { kind: "terminal", generation: 7, targetGeneration: 8, update: "deferred" },
        ],
        ...overrides,
      },
    },
  };
}

test("hides indicator when Host is current, offline, or non-host Pane", async () => {
  const currentVersions = makeVersions({
    hosts: [
      { kind: "agent", generation: 99, targetGeneration: 99, update: "current" },
      { kind: "terminal", generation: 8, targetGeneration: 8, update: "current" },
    ],
  });
  await act(() =>
    render(
      <PaneHostUpdateButton
        pane={rootAgentPane}
        daemonId="host"
        daemonStatus="online"
        agentStatus={{ paneId: "pane-agent", state: "idle" }}
        versions={currentVersions}
      />,
    ),
  );
  expect(container.querySelector(".pane-host-update-button")).toBeNull();

  await act(() =>
    render(
      <PaneHostUpdateButton
        pane={terminalPane}
        daemonId="host"
        daemonStatus="offline"
        agentStatus={undefined}
        versions={makeVersions()}
      />,
    ),
  );
  expect(container.querySelector(".pane-host-update-button")).toBeNull();

  await act(() =>
    render(
      <PaneHostUpdateButton
        pane={gitPane}
        daemonId="host"
        daemonStatus="online"
        agentStatus={undefined}
        versions={makeVersions()}
      />,
    ),
  );
  expect(container.querySelector(".pane-host-update-button")).toBeNull();
});

test("shows single-pane force-move dialog for an outdated movable Agent Pane", async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetch);

  const status: AgentPaneStatus = {
    paneId: "pane-agent",
    state: "idle",
    hostUpdate: {
      generation: 98,
      targetGeneration: 99,
      compatible: true,
      canMove: true,
      resumable: true,
    },
  };
  await act(() =>
    render(
      <PaneHostUpdateButton
        pane={rootAgentPane}
        daemonId="host"
        daemonStatus="online"
        agentStatus={status}
        versions={makeVersions()}
      />,
    ),
  );

  const trigger = container.querySelector<HTMLButtonElement>(".pane-host-update-button");
  expect(trigger).not.toBeNull();
  expect(trigger?.textContent).toContain("이전 Host");
  expect(trigger?.className).toContain("text-warning");

  await act(() => trigger?.click());
  expect(document.body.textContent).toContain("이 에이전트 패널만 새 Host로 교체할까요?");
  expect(document.body.textContent).toContain(
    "다른 에이전트 패널과 열려 있는 터미널은 영향을 받지 않습니다",
  );

  const confirm = document.querySelector<HTMLButtonElement>('[data-slot="alert-dialog-action"]');
  expect(confirm?.textContent).toContain("이 패널 교체");
  await act(() => confirm?.click());

  expect(fetch).toHaveBeenCalledWith(
    "/api/daemons/host/agent-panes/pane-agent/move-host",
    expect.objectContaining({ method: "POST" }),
  );
});

test("falls back to restartAgentHosts when no target slot is ready for single-pane move", async () => {
  const fetch = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          operationId: "op-1",
          action: "restartAgentHosts",
          state: "running",
          phase: "requested",
          detail: null,
          targetVersion: null,
          startedAt: 1,
          updatedAt: 1,
        }),
        { status: 202, headers: { "Content-Type": "application/json" } },
      ),
  );
  vi.stubGlobal("fetch", fetch);

  const status: AgentPaneStatus = {
    paneId: "pane-agent",
    state: "unavailable",
    hostUpdate: {
      generation: 83,
      targetGeneration: 99,
      compatible: false,
      canMove: false,
      resumable: true,
    },
  };
  await act(() =>
    render(
      <PaneHostUpdateButton
        pane={rootAgentPane}
        daemonId="host"
        daemonStatus="online"
        agentStatus={status}
        versions={makeVersions()}
      />,
    ),
  );

  const trigger = container.querySelector<HTMLButtonElement>(".pane-host-update-button");
  expect(trigger?.textContent).toContain("Host 교체 필요");
  expect(trigger?.className).toContain("text-warning");

  await act(() => trigger?.click());
  expect(document.body.textContent).toContain("에이전트 프로세스를 교체할까요?");
  expect(document.body.textContent).toContain("열려 있는 터미널 3개는 그대로 유지됩니다");

  const confirm = document.querySelector<HTMLButtonElement>('[data-slot="alert-dialog-action"]');
  await act(() => confirm?.click());

  expect(fetch).toHaveBeenCalledWith(
    "/api/daemons/host/maintenance",
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ action: "restartAgentHosts" }),
    }),
  );
});

test("shows targeted Terminal Host replacement on outdated Terminal Panes (including mobile)", async () => {
  const fetch = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          operationId: "op-2",
          action: "restartTerminalHost",
          state: "running",
          phase: "requested",
          detail: null,
          targetVersion: null,
          startedAt: 1,
          updatedAt: 1,
        }),
        { status: 202, headers: { "Content-Type": "application/json" } },
      ),
  );
  vi.stubGlobal("fetch", fetch);

  await act(() =>
    render(
      <PaneHostUpdateButton
        mobile
        pane={terminalPane}
        daemonId="host"
        daemonStatus="online"
        agentStatus={undefined}
        versions={makeVersions()}
      />,
    ),
  );

  const trigger = container.querySelector<HTMLButtonElement>(".pane-host-update-button");
  expect(trigger).not.toBeNull();
  expect(trigger?.className).toContain("size-11");
  expect(trigger?.className).toContain("rounded-full");
  expect(trigger?.className).toContain("text-warning");

  await act(() => trigger?.click());
  expect(document.body.textContent).toContain("터미널 프로세스를 교체할까요?");
  expect(document.body.textContent).toContain("터미널 3개의 셸 프로세스가 종료");
  expect(document.body.textContent).toContain("실행 중 에이전트 2개는 그대로 유지됩니다");

  const confirm = document.querySelector<HTMLButtonElement>('[data-slot="alert-dialog-action"]');
  await act(() => confirm?.click());

  expect(fetch).toHaveBeenCalledWith(
    "/api/daemons/host/maintenance",
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ action: "restartTerminalHost" }),
    }),
  );
});
