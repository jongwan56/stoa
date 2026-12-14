// @vitest-environment jsdom
import { type Child, mount } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { type Versions, WEB_BUILD } from "../versions";
import { HostVersionDetails, MaintenanceDetail, MaintenanceStatus } from "./version-info";

const openMaintenance = vi.hoisted(() => vi.fn());
vi.mock("../e2e/runtime", () => ({ openSealedHostValue: openMaintenance }));

test("renders only sealed maintenance detail bound to the operation", async () => {
  const detail = "stoa-canary-maintenance-output";
  const record = {
    operationId: "expected",
    action: "upgrade",
    state: "failed",
    phase: "unknown",
    detail: "e1.3.maintenance.detail.opaque",
    summary: "Host가 유지 관리 작업을 완료하지 못했습니다.",
    targetVersion: "0.3.0",
    startedAt: 10,
    updatedAt: 20,
  } as const;
  openMaintenance
    .mockResolvedValueOnce({
      purpose: "maintenance.detail",
      clear: { operationId: "other", localized: { key: "", text: detail } },
    })
    .mockResolvedValueOnce({
      purpose: "maintenance.detail",
      clear: { operationId: record.operationId, localized: { key: "", text: detail } },
    });
  await act(() =>
    render(
      <>
        <MaintenanceStatus maintenance={record} />
        <MaintenanceDetail daemonId="host" maintenance={record} />
      </>,
    ),
  );
  expect(container.textContent).toContain(record.summary);
  expect(container.textContent).not.toContain(detail);
  await act(() => render(<MaintenanceDetail daemonId="host" maintenance={record} />));
  await vi.waitFor(() => expect(container.textContent).toContain(detail));
  expect(openMaintenance).toHaveBeenLastCalledWith("host", record.detail);
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
/** Runs `fn`, then lets the promises it started settle. */
const act = async (fn: () => unknown) => {
  await fn();
  await tick();
};
/** Mounts `view` in the container in place of what was there. */
function render(view: Child) {
  unmount?.();
  unmount = mount(view, container);
}

let container: HTMLDivElement;
let unmount: (() => void) | undefined;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
});

afterEach(async () => {
  unmount?.();
  unmount = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

test("separates safe Daemon restart from destructive all-Host restart", async () => {
  await act(async () =>
    render(
      <HostVersionDetails
        versions={hostVersions()}
        host={{ id: "host", name: "MacBook", status: "online" }}
      />,
    ),
  );

  await openAdvanced();
  await act(async () => required(buttonWithText(container, "재시작")).click());
  expect(document.body.textContent).toContain("에이전트 2개와 터미널 3개는 계속 실행");
  await act(async () =>
    required(
      document.querySelector<HTMLButtonElement>('[data-slot="alert-dialog-cancel"]'),
    ).click(),
  );

  await act(async () => required(buttonWithText(container, "모든 프로세스 강제 재시작")).click());
  expect(document.body.textContent).toContain("실행 중 에이전트 2개는 중단");
  expect(document.body.textContent).toContain("터미널 3개의 셸 프로세스가 종료");
});

test("submits an owner-scoped maintenance action and renders immediate progress", async () => {
  const fetch = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          operationId: "operation",
          action: "upgrade",
          state: "running",
          phase: "requested",
          detail: null,
          summary: "Host가 요청을 확인하는 중입니다.",
          targetVersion: "0.3.0",
          startedAt: 10,
          updatedAt: 10,
        }),
        { status: 202, headers: { "Content-Type": "application/json" } },
      ),
  );
  vi.stubGlobal("fetch", fetch);
  await act(async () =>
    render(
      <HostVersionDetails
        versions={hostVersions()}
        host={{ id: "host", name: "MacBook", status: "online" }}
      />,
    ),
  );

  await act(async () => required(buttonWithText(container, "업데이트")).click());
  await act(async () =>
    required(
      document.querySelector<HTMLButtonElement>('[data-slot="alert-dialog-action"]'),
    ).click(),
  );

  expect(fetch).toHaveBeenCalledWith(
    "/api/daemons/host/maintenance",
    expect.objectContaining({ method: "POST", body: JSON.stringify({ action: "upgrade" }) }),
  );
  const status = container.querySelector('[role="status"]');
  expect(status?.textContent).toContain("진행 중");
  expect(status?.textContent).toContain("Host가 요청을 확인하는 중입니다.");
});

test("shows the CLI command before opening advanced settings when an update is available", async () => {
  const current = hostVersions();
  current.daemons.host = {
    ...required(current.daemons.host ?? null),
    update: "available",
  };
  // A Host whose connection is coming back cannot take maintenance yet.
  await act(async () =>
    render(
      <HostVersionDetails
        versions={current}
        host={{ id: "host", name: "MacBook", status: "reconnecting" }}
      />,
    ),
  );

  const command = '[aria-label="업데이트 명령어 복사"]';
  expect(container.querySelector(command)).not.toBeNull();
  expect(buttonWithText(container, "업데이트")).toBeNull();

  await openAdvanced();
  expect(container.querySelectorAll(command)).toHaveLength(1);
});

test("tells which Pane an Agent Host update waits for and how to apply it now", async () => {
  const waiting = hostVersions();
  waiting.daemons.host = {
    ...required(waiting.daemons.host ?? null),
    hosts: [
      {
        kind: "agent",
        generation: 14,
        targetGeneration: 15,
        update: "automatic",
        waiting: { reason: "turn", paneId: "pane", since: 1_793_000_000 },
      },
      { kind: "terminal", generation: 3, targetGeneration: 3, update: "current" },
    ],
  };
  const describePane = vi.fn((paneId: string) => (paneId === "pane" ? "stoa › 이미지" : null));
  await act(async () =>
    render(
      <HostVersionDetails
        versions={waiting}
        host={{ id: "host", name: "MacBook", status: "online" }}
        describePane={describePane}
      />,
    ),
  );

  await openAdvanced();
  const status = required(
    [...container.querySelectorAll('[role="status"]')].find((element) =>
      element.textContent?.includes("에이전트 프로세스 업데이트 대기 중"),
    ) ?? null,
  );
  expect(status.textContent).toContain("‘stoa › 이미지’ 패널에서 실행 중인 작업이 끝나기를");
  expect(container.textContent).toContain("열려 있는 패널은 연결되지 않습니다");
  expect(buttonWithText(container, "모든 프로세스 강제 재시작")).not.toBeNull();

  const notResumable = required(waiting.daemons.host ?? null);
  waiting.daemons.host = {
    ...notResumable,
    hosts: notResumable.hosts.map((process) =>
      process.kind === "agent"
        ? {
            ...process,
            waiting: { reason: "notResumable", paneId: "closed", since: 1_793_000_000 },
          }
        : process,
    ),
  };
  await act(async () =>
    render(
      <HostVersionDetails
        versions={{ ...waiting }}
        host={{ id: "host", name: "MacBook", status: "online" }}
        describePane={describePane}
      />,
    ),
  );
  await openAdvanced();
  expect(container.textContent).toContain("한 패널의 에이전트는 세션을 이어갈 수 없어");

  // A Daemon that keeps using the outdated Host says its Panes keep working until the update.
  const compatible = required(waiting.daemons.host ?? null);
  waiting.daemons.host = {
    ...compatible,
    hosts: compatible.hosts.map((process) =>
      process.kind === "agent"
        ? {
            ...process,
            compatibleGeneration: 14,
            waiting: { reason: "request", paneId: "pane", since: 1_793_000_000 },
          }
        : process,
    ),
  };
  await act(async () =>
    render(
      <HostVersionDetails
        versions={{ ...waiting }}
        host={{ id: "host", name: "MacBook", status: "online" }}
        describePane={describePane}
      />,
    ),
  );
  await openAdvanced();
  expect(container.textContent).toContain("‘stoa › 이미지’ 패널의 승인이나 질문에 답하기를");
  expect(container.textContent).toContain("열려 있는 패널은 기존 프로세스에서 계속 동작합니다");
  expect(container.textContent).not.toContain("연결되지 않습니다");
});

test("shows no Agent Host wait for a current Host or an offline Daemon", async () => {
  const waiting = hostVersions();
  waiting.daemons.host = {
    ...required(waiting.daemons.host ?? null),
    hosts: [{ kind: "agent", generation: 14, targetGeneration: 15, update: "automatic" }],
  };
  await act(async () =>
    render(
      <HostVersionDetails
        versions={waiting}
        host={{ id: "host", name: "MacBook", status: "offline" }}
      />,
    ),
  );
  await openAdvanced();
  expect(container.textContent).not.toContain("에이전트 프로세스 업데이트 대기");

  await act(async () =>
    render(
      <HostVersionDetails
        versions={hostVersions()}
        host={{ id: "host", name: "MacBook", status: "online" }}
      />,
    ),
  );
  await openAdvanced();
  expect(container.textContent).not.toContain("에이전트 프로세스 업데이트 대기");

  await act(async () =>
    render(
      <HostVersionDetails
        versions={waiting}
        host={{ id: "host", name: "MacBook", status: "online" }}
      />,
    ),
  );
  await openAdvanced();
  expect(container.textContent).toContain("에이전트 프로세스 업데이트를 준비하고 있습니다");
});

test("tells how many open Panes keep the previous Agent Host", async () => {
  const waiting = hostVersions();
  waiting.daemons.host = {
    ...required(waiting.daemons.host ?? null),
    hosts: [
      {
        kind: "agent",
        generation: 15,
        targetGeneration: 15,
        compatibleGeneration: 14,
        update: "automatic",
        waiting: { reason: "openPanes", paneCount: 3, since: 1_793_000_000 },
      },
    ],
  };
  await act(async () =>
    render(
      <HostVersionDetails
        versions={waiting}
        host={{ id: "host", name: "MacBook", status: "online" }}
      />,
    ),
  );
  await openAdvanced();
  const status = required(
    [...container.querySelectorAll('[role="status"]')].find((element) =>
      element.textContent?.includes("이전 에이전트 프로세스 유지 중"),
    ) ?? null,
  );
  expect(status.textContent).toContain("열려 있는 패널 3개는 쉴 때 새 프로세스로 옮겨지고");
  expect(status.textContent).toContain(
    "다시 열 수 없는 패널은 닫을 때까지 이전 프로세스에 남습니다",
  );
  expect(status.textContent).not.toContain("잠시 다시 연결됩니다");

  // Every slot the Daemon may run holds older Panes, so the new Host waits for one to empty.
  const host = required(waiting.daemons.host ?? null);
  waiting.daemons.host = {
    ...host,
    hosts: host.hosts.map((process) => ({
      ...process,
      generation: 14,
      waiting: { reason: "hostLimit" as const, paneCount: 5, since: 1_793_000_000 },
    })),
  };
  await act(async () =>
    render(
      <HostVersionDetails
        versions={{ ...waiting }}
        host={{ id: "host", name: "MacBook", status: "online" }}
      />,
    ),
  );
  await openAdvanced();
  expect(container.textContent).toContain("이전 에이전트 프로세스 유지 중");
  expect(container.textContent).toContain(
    "열려 있는 패널 5개 때문에 새 프로세스를 시작할 자리가 없어",
  );

  // An older Agent Host below the compatible generation keeps disconnected Panes until replaced
  // explicitly or closed.
  const incompatible = required(waiting.daemons.host ?? null);
  waiting.daemons.host = {
    ...incompatible,
    hosts: incompatible.hosts.map((process) => ({
      ...process,
      generation: 15,
      targetGeneration: 15,
      compatibleGeneration: 15,
      update: "automatic" as const,
      waiting: { reason: "incompatiblePanes" as const, paneCount: 2, since: 1_793_000_000 },
    })),
  };
  await act(async () =>
    render(
      <HostVersionDetails
        versions={{ ...waiting }}
        host={{ id: "host", name: "Desktop Windows", status: "online" }}
      />,
    ),
  );
  await openAdvanced();
  expect(container.textContent).toContain("호환되지 않는 이전 에이전트 프로세스 유지 중");
  expect(container.textContent).toContain(
    "열려 있는 패널 2개는 프로세스를 교체하거나 패널을 닫을 때까지",
  );
  expect(container.textContent).toContain("연결이 끊긴 상태로 남습니다");
  expect(container.textContent).toContain("stoa daemon restart --agent-hosts");
  expect(container.textContent).not.toContain("작업 없이 쉬는 동안 새 Host로 옮겨지고");
});

test("offers targeted Agent Host and Terminal Host replacement when supported", async () => {
  const fetch = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          operationId: "op-targeted",
          action: "restartTerminalHost",
          state: "running",
          phase: "restarting",
          detail: "Agent Host를 유지한 채 Terminal Host와 Daemon을 교체합니다.",
          targetVersion: null,
          startedAt: 10,
          updatedAt: 10,
        }),
        { status: 202, headers: { "Content-Type": "application/json" } },
      ),
  );
  vi.stubGlobal("fetch", fetch);

  const outdated = hostVersions();
  outdated.daemons.host = {
    ...required(outdated.daemons.host ?? null),
    hosts: [
      {
        kind: "agent",
        generation: 99,
        targetGeneration: 99,
        compatibleGeneration: 84,
        update: "automatic",
        waiting: { reason: "openPanes", paneCount: 2, since: 1_793_000_000 },
      },
      { kind: "terminal", generation: 7, targetGeneration: 8, update: "deferred" },
    ],
  };

  await act(async () =>
    render(
      <HostVersionDetails
        versions={outdated}
        host={{ id: "host", name: "MacBook", status: "online" }}
      />,
    ),
  );

  expect(container.textContent).not.toContain("호환 버전");
  expect(buttonWithText(container, "터미널 프로세스 교체")).toBeNull();

  await openAdvanced();
  expect(container.textContent).toContain("이전 터미널 프로세스 유지 중");
  expect(container.textContent).toContain("호환 버전 7 → 8");
  expect(buttonWithText(container, "에이전트 프로세스 교체")).not.toBeNull();
  const terminalButton = required(buttonWithText(container, "터미널 프로세스 교체"));

  await act(async () => terminalButton.click());
  expect(document.body.textContent).toContain("터미널 프로세스를 교체할까요?");
  expect(document.body.textContent).toContain("실행 중 에이전트 2개는 그대로 유지됩니다");

  await act(async () =>
    required(
      document.querySelector<HTMLButtonElement>('[data-slot="alert-dialog-action"]'),
    ).click(),
  );
  expect(fetch).toHaveBeenCalledWith(
    "/api/daemons/host/maintenance",
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ action: "restartTerminalHost" }),
    }),
  );
});

async function openAdvanced() {
  await act(() => required(buttonWithText(container, "고급")).click());
}

function hostVersions(): Versions {
  return {
    server: WEB_BUILD,
    web: WEB_BUILD,
    latestDaemon: { version: "0.3.0", checkedAt: 10 },
    daemons: {
      host: {
        version: "0.2.0",
        update: "available",
        maintenance: null,
        activity: { activeAgents: 2, terminals: 3 },
        hosts: [],
      },
    },
  };
}

function buttonWithText(parent: ParentNode, text: string) {
  return (
    [...parent.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => (button.getAttribute("aria-label") ?? button.textContent)?.trim() === text,
    ) ?? null
  );
}

function required<T>(value: T | null): T {
  if (value === null) throw new Error("Missing test element");
  return value;
}
