// @vitest-environment jsdom
import { mount, signal } from "@stoa/view";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { HostJobDetail, HostJobSummary, HostJobsResponse } from "../api";
import type { DaemonProjection, HostJobsSummary } from "../generated/v3-server-message.schema";
import type { Projection } from "../model";
import { act } from "../test-support/act";
import {
  formatRunDuration,
  formatTriggerLabel,
  HostJobsDialog,
  hostJobsIndicator,
  runStateMeta,
  runText,
} from "./host-jobs-dialog";

const onlineHost: DaemonProjection = {
  id: "019a0000-0000-7000-8000-000000000001",
  name: "Mac Studio",
  revision: 0,
  status: "online",
};

const offlineHost: DaemonProjection = {
  ...onlineHost,
  status: "offline",
};

const livePaneId = "019a0000-0000-7000-8000-000000000010";
const liveTabId = "019a0000-0000-7000-8000-000000000011";
const liveWorkspaceId = "019a0000-0000-7000-8000-000000000012";

const baseProjection: Projection = {
  sequence: 1,
  workspaceIndex: { revision: 1, workspaceIds: [liveWorkspaceId] },
  daemons: { [onlineHost.id]: onlineHost },
  workspaces: {
    [liveWorkspaceId]: {
      id: liveWorkspaceId,
      daemonId: onlineHost.id,
      name: "Work",
      revision: 1,
      tabIds: [liveTabId],
    },
  },
  tabs: {
    [liveTabId]: {
      id: liveTabId,
      workspaceId: liveWorkspaceId,
      name: "Agent",
      revision: 1,
      layout: { type: "leaf", paneId: livePaneId },
      panes: {
        [livePaneId]: {
          id: livePaneId,
          content: {
            type: "rootAgent",
            provider: "claude",
            providerSessionId: "sess-1",
          },
        },
      },
    },
  },
  agentStatuses: {},
  terminalCommands: {},
  terminalDirectories: {},
  hostAgents: {},
  hostJobs: {},
  hostPreviewEnabled: false,
  hostPreviewEmbedEnabled: false,
};

const sampleJob: HostJobSummary = {
  id: "019a0000-0000-7000-8000-000000000100",
  name: "Booking.com 알림 확인",
  enabled: true,
  path: "/Users/dev/.config/stoa/jobs/booking.md",
  triggers: ["every: 30m"],
  hasGate: true,
  target: `pane:${livePaneId}`,
  paneId: livePaneId,
  cwd: "/Users/dev/src",
  workspace: "Work",
  nextRunAt: "2026-11-26T01:30:00+09:00",
  lastRunAt: "2026-11-26T01:00:00+09:00",
  lastRunState: "skipped",
  lastRunSummary: "no new lines",
  activeRuns: 0,
  totalRuns: 3,
};

const sampleDetail: HostJobDetail = {
  job: sampleJob,
  targetKind: "pane",
  overlap: "skip",
  dailyLimit: 24,
  gate: {
    command: "check-inbox --new",
    when: "new",
    timeout: "30s",
  },
  gateState: {
    lastCheckedAt: "2026-11-26T01:00:00+09:00",
    lastOutcome: "skipped",
  },
  webhookAuth: "secret/hmac",
  body: "새 답장이 오면 요약해서 알려줘.",
  recentRuns: [
    {
      id: "019a0000-0000-7000-8000-000000000201",
      jobId: sampleJob.id,
      runNumber: 3,
      triggerKind: "schedule",
      targetKind: "pane",
      state: "skipped",
      summary: "no new lines",
      startedAt: "2026-11-26T01:00:00+09:00",
      finishedAt: "2026-11-26T01:00:02+09:00",
    },
    {
      id: "019a0000-0000-7000-8000-000000000200",
      jobId: sampleJob.id,
      runNumber: 2,
      triggerKind: "manual",
      targetKind: "pane",
      state: "completed",
      paneId: livePaneId,
      startedAt: "2026-11-26T00:30:00+09:00",
      finishedAt: "2026-11-26T00:31:15+09:00",
    },
  ],
};

let cleanup: (() => void) | null = null;

afterEach(() => {
  cleanup?.();
  cleanup = null;
  document.body.innerHTML = "";
});

describe("host jobs helpers", () => {
  test("hostJobsIndicator stays quiet at rest and surfaces running or errors cleanly", () => {
    expect(
      hostJobsIndicator({ total: 0, enabled: 0, running: 0, failed: 0, invalid: 0 }, true),
    ).toEqual({ tone: "none", tooltip: "자동화 · 작업 없음", statusLabel: "작업 없음" });

    expect(
      hostJobsIndicator({ total: 2, enabled: 2, running: 0, failed: 0, invalid: 0 }, true),
    ).toEqual({ tone: "none", tooltip: "자동화 · 활성 2", statusLabel: "활성 2" });

    expect(
      hostJobsIndicator({ total: 2, enabled: 2, running: 1, failed: 0, invalid: 0 }, true),
    ).toEqual({
      tone: "running",
      tooltip: "자동화 · 실행 중 1 · 활성 2",
      statusLabel: "실행 중 1 · 활성 2",
    });

    // Offline Host suppresses the live running dot.
    expect(
      hostJobsIndicator({ total: 2, enabled: 2, running: 1, failed: 0, invalid: 0 }, false).tone,
    ).toBe("none");

    expect(
      hostJobsIndicator({ total: 2, enabled: 1, running: 1, failed: 1, invalid: 1 }, true),
    ).toEqual({
      tone: "error",
      tooltip: "자동화 · 실행 중 1 · 오류 1 · 파일 오류 1 · 활성 1",
      statusLabel: "실행 중 1 · 오류 1 · 파일 오류 1 · 활성 1",
    });
  });

  test("formats triggers, durations, and run states", () => {
    expect(formatTriggerLabel("every: 30m")).toBe("매 30분");
    expect(formatTriggerLabel("cron: 0 9 * * 1-5")).toBe("cron 0 9 * * 1-5");
    expect(formatTriggerLabel("webhook (secret/hmac)")).toBe("Webhook (secret/hmac)");
    expect(formatTriggerLabel("manual")).toBe("수동 실행");

    expect(formatRunDuration("2026-11-26T01:00:00Z", "2026-11-26T01:00:00.400Z")).toBe("<1초");
    expect(formatRunDuration("2026-11-26T01:00:00Z", "2026-11-26T01:01:15Z")).toBe("1분 15초");
    expect(runStateMeta("waiting_pane")).toEqual({ label: "패널 대기", tone: "running" });
    expect(runStateMeta("skipped").label).toBe("건너뜀");
    expect(runStateMeta("failed")).toEqual({ label: "실패", tone: "error" });
  });

  test("shows a run's error or summary in this page's language when the Host sent its sentence", () => {
    const words = "The command exited with code 2.";
    expect(
      runText(words, {
        key: "daemon.jobs.run.commandExited",
        params: { code: "2" },
        text: words,
      }),
    ).toBe("명령이 종료 코드 2로 끝났습니다.");
    expect(
      runText("The gate's output hasn't changed.", {
        key: "daemon.jobs.skip.gateUnchanged",
        text: "The gate's output hasn't changed.",
      }),
    ).toBe("gate 출력이 바뀌지 않았습니다.");
    // Someone else's words, a sentence this page does not know, and older Hosts read as sent.
    expect(runText("fatal: not a git repository", null)).toBe("fatal: not a git repository");
    expect(runText(words, { key: "daemon.jobs.run.newer", text: words })).toBe(words);
    expect(runText(null, undefined)).toBeUndefined();
  });
});

describe("HostJobsDialog", () => {
  test("lists jobs, shows invalid file warnings, navigates to detail, toggles, runs, and jumps to live Pane", async () => {
    const query = vi.fn(
      async (
        _daemonId: string,
        action: { type: string; enabled?: boolean },
      ): Promise<HostJobsResponse> => {
        if (action.type === "list") {
          return {
            type: "list",
            jobsDir: "/Users/dev/.config/stoa/jobs",
            jobs: [sampleJob],
            invalid: [
              {
                path: "/Users/dev/.config/stoa/jobs/broken.md",
                error: "missing closing `---`",
              },
            ],
          };
        }
        if (action.type === "show") {
          return { type: "show", detail: sampleDetail };
        }
        if (action.type === "setEnabled") {
          return {
            type: "setEnabled",
            job: { ...sampleJob, enabled: Boolean(action.enabled) },
          };
        }
        if (action.type === "run") {
          return {
            type: "run",
            run: {
              id: "019a0000-0000-7000-8000-000000000202",
              jobId: sampleJob.id,
              runNumber: 4,
              triggerKind: "manual",
              targetKind: "pane",
              state: "skipped",
              summary: "no new lines",
              startedAt: "2026-11-26T01:05:00+09:00",
              finishedAt: "2026-11-26T01:05:01+09:00",
            },
          };
        }
        throw new Error(`unexpected action ${action.type}`);
      },
    );
    const onNavigatePane = vi.fn();
    const open = signal(true);
    const summary = signal<HostJobsSummary | undefined>({
      total: 1,
      enabled: 1,
      running: 0,
      failed: 0,
      invalid: 1,
    });
    const host = document.createElement("div");
    document.body.append(host);

    await act(() => {
      cleanup = mount(
        () => (
          <HostJobsDialog
            open={open}
            onOpenChange={(next) => open.set(next)}
            daemon={onlineHost}
            summary={summary}
            projection={baseProjection}
            onNavigatePane={onNavigatePane}
            query={query}
          />
        ),
        host,
      );
    });

    expect(query).toHaveBeenCalledWith(onlineHost.id, { type: "list" });
    expect(document.body.textContent).toContain("Booking.com 알림 확인");
    expect(document.body.textContent).toContain("매 30분");
    expect(document.body.textContent).toContain("no new lines");
    expect(document.body.textContent).toContain("불러오지 못한 작업 파일 1개");
    expect(document.body.textContent).toContain("/Users/dev/.config/stoa/jobs/broken.md");

    // Toggle switch in list view.
    const toggle = document.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Booking.com 알림 확인 활성화"]',
    );
    expect(toggle).not.toBeNull();
    await act(() => {
      toggle?.click();
    });
    expect(query).toHaveBeenCalledWith(onlineHost.id, {
      type: "setEnabled",
      jobId: sampleJob.id,
      enabled: false,
    });

    // Run now in list view.
    const runBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Booking.com 알림 확인 지금 실행"]',
    );
    expect(runBtn).not.toBeNull();
    await act(() => {
      runBtn?.click();
    });
    expect(query).toHaveBeenCalledWith(onlineHost.id, {
      type: "run",
      jobId: sampleJob.id,
      skipGate: false,
    });
    expect(document.body.textContent).toContain("수동 실행 #4");

    // Open detail view.
    const detailBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Booking.com 알림 확인 상세 보기"]',
    );
    await act(() => {
      detailBtn?.click();
    });
    expect(query).toHaveBeenCalledWith(onlineHost.id, { type: "show", jobId: sampleJob.id });
    expect(document.body.textContent).toContain("새 답장이 오면 요약해서 알려줘.");
    expect(document.body.textContent).toContain("check-inbox --new");
    expect(document.body.textContent).toContain("stoa job hook");
    expect(document.body.textContent).toContain(
      "Webhook 요청은 서버를 거쳐 암호화 없이 전달됩니다.",
    );
    expect(document.body.textContent).toContain("최근 실행 이력");

    // Jump to live Pane from detail view.
    const jumpBtn = [...document.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("패널로 이동"),
    );
    expect(jumpBtn).toBeDefined();
    await act(() => {
      jumpBtn?.click();
    });
    expect(onNavigatePane).toHaveBeenCalledWith(liveWorkspaceId, {
      tabId: liveTabId,
      paneId: livePaneId,
    });
    expect(open()).toBe(false);
  });

  test("shows quiet offline message without querying when Host is offline", async () => {
    const query = vi.fn();
    const open = signal(true);
    const host = document.createElement("div");
    document.body.append(host);

    await act(() => {
      cleanup = mount(
        () => (
          <HostJobsDialog
            open={open}
            onOpenChange={(next) => open.set(next)}
            daemon={offlineHost}
            summary={{ total: 1, enabled: 1, running: 0, failed: 0, invalid: 0 }}
            projection={baseProjection}
            onNavigatePane={vi.fn()}
            query={query}
          />
        ),
        host,
      );
    });

    expect(query).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Host가 오프라인 상태입니다");
  });

  test("confirms and deletes a job from list or detail view, and explains unsupported Hosts", async () => {
    const secondJob: HostJobSummary = {
      ...sampleJob,
      id: "019a0000-0000-7000-8000-000000000101",
      name: "매일 리포트",
      enabled: false,
      activeRuns: 1,
    };
    const secondDetail: HostJobDetail = {
      ...sampleDetail,
      job: secondJob,
    };
    let currentJobs = [sampleJob, secondJob];
    const query = vi.fn(
      async (
        _daemonId: string,
        action: { type: string; jobId?: string },
      ): Promise<HostJobsResponse> => {
        if (action.type === "list") {
          return {
            type: "list",
            jobsDir: "/Users/dev/.config/stoa/jobs",
            jobs: [...currentJobs],
            invalid: [],
          };
        }
        if (action.type === "show") {
          return {
            type: "show",
            detail: action.jobId === secondJob.id ? secondDetail : sampleDetail,
          };
        }
        if (action.type === "delete" && action.jobId) {
          currentJobs = currentJobs.filter((job) => job.id !== action.jobId);
          return { type: "delete", jobId: action.jobId };
        }
        throw new Error(`unexpected action ${action.type}`);
      },
    );

    const open = signal(true);
    const host = document.createElement("div");
    document.body.append(host);

    await act(() => {
      cleanup = mount(
        () => (
          <HostJobsDialog
            open={open}
            onOpenChange={(next) => open.set(next)}
            daemon={onlineHost}
            summary={{ total: 2, enabled: 1, running: 1, failed: 0, invalid: 0 }}
            projection={baseProjection}
            onNavigatePane={vi.fn()}
            query={query}
          />
        ),
        host,
      );
    });

    // Cancel delete from list view leaves the job untouched.
    const listDeleteBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Booking.com 알림 확인 삭제"]',
    );
    expect(listDeleteBtn).not.toBeNull();
    expect(listDeleteBtn?.dataset.variant).toBe("ghost");
    await act(() => {
      listDeleteBtn?.click();
    });
    const alert = document.querySelector('[role="alertdialog"]');
    expect(alert?.textContent).toContain("Booking.com 알림 확인 자동화를 삭제할까요?");
    const cancelBtn = [...(alert?.querySelectorAll("button") ?? [])].find(
      (btn) => btn.textContent?.trim() === "취소",
    );
    await act(() => {
      cancelBtn?.click();
    });
    expect(query).not.toHaveBeenCalledWith(onlineHost.id, {
      type: "delete",
      jobId: sampleJob.id,
    });
    expect(document.body.textContent).toContain("Booking.com 알림 확인");

    // Confirm delete from list view removes the row.
    await act(() => {
      listDeleteBtn?.click();
    });
    const confirmBtn = document.querySelector<HTMLButtonElement>(
      '[role="alertdialog"] [data-slot="alert-dialog-action"]',
    );
    expect(confirmBtn?.dataset.variant).toBe("destructive");
    await act(() => {
      confirmBtn?.click();
    });
    expect(query).toHaveBeenCalledWith(onlineHost.id, {
      type: "delete",
      jobId: sampleJob.id,
    });
    expect(document.body.textContent).toContain("Booking.com 알림 확인 자동화를 삭제했습니다.");
    expect(document.querySelector('button[aria-label="Booking.com 알림 확인 삭제"]')).toBeNull();

    // Open detail view of the running second job and delete it from detail view.
    const secondDetailBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="매일 리포트 상세 보기"]',
    );
    await act(() => {
      secondDetailBtn?.click();
    });
    const detailDeleteBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "삭제",
    );
    expect(detailDeleteBtn).toBeDefined();
    expect(detailDeleteBtn?.dataset.variant).toBe("outline");
    await act(() => {
      detailDeleteBtn?.click();
    });
    const runningAlert = document.querySelector('[role="alertdialog"]');
    expect(runningAlert?.textContent).toContain("이미 실행 중인 작업은 계속 진행되며");
    const confirmDetailBtn = document.querySelector<HTMLButtonElement>(
      '[role="alertdialog"] [data-slot="alert-dialog-action"]',
    );
    await act(() => {
      confirmDetailBtn?.click();
    });
    expect(query).toHaveBeenCalledWith(onlineHost.id, {
      type: "delete",
      jobId: secondJob.id,
    });
    expect(document.body.textContent).toContain("매일 리포트 자동화를 삭제했습니다.");
    expect(document.body.textContent).toContain("등록된 자동화 작업이 없습니다");
  });

  test("opens straight to a linked job detail view when initialJobId is provided", async () => {
    const query = vi.fn(
      async (_daemonId: string, action: { type: string }): Promise<HostJobsResponse> => {
        if (action.type === "list") {
          return {
            type: "list",
            jobsDir: "/Users/dev/.config/stoa/jobs",
            jobs: [sampleJob],
            invalid: [],
          };
        }
        if (action.type === "show") {
          return { type: "show", detail: sampleDetail };
        }
        throw new Error(`unexpected action ${action.type}`);
      },
    );
    const host = document.createElement("div");
    document.body.append(host);
    await act(() => {
      cleanup = mount(
        () => (
          <HostJobsDialog
            open={true}
            onOpenChange={() => {}}
            daemon={onlineHost}
            summary={{ total: 1, enabled: 1, running: 0, failed: 0, invalid: 0 }}
            projection={baseProjection}
            initialJobId={sampleJob.id}
            onNavigatePane={() => {}}
            query={query}
          />
        ),
        host,
      );
    });

    expect(query).toHaveBeenCalledWith(onlineHost.id, { type: "show", jobId: sampleJob.id });
    expect(document.body.textContent).toContain("새 답장이 오면 요약해서 알려줘.");
    expect(document.body.textContent).toContain("목록으로");
  });
});
