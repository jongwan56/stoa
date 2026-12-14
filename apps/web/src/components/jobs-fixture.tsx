import { type Child, computed, signal, untrack } from "@stoa/view";
import { Button } from "@/ui/button";
import type {
  HostInvalidJobFile,
  HostJobDetail,
  HostJobRun,
  HostJobsAction,
  HostJobsResponse,
} from "../api";
import type { DaemonProjection, HostJobsSummary } from "../generated/v3-server-message.schema";
import type { Projection } from "../model";
import { HostJobsDialog } from "./host-jobs-dialog";

type JobsState = "default" | "empty" | "offline";

const HOST_ID = "00000000-0000-7000-8000-000000000701";
const WORKSPACE_ID = "00000000-0000-7000-8000-000000000702";
const TAB_ID = "00000000-0000-7000-8000-000000000703";
const PANE_ID = "00000000-0000-7000-8000-000000000704";

const JOBS_DIR = "/Users/fixture/.config/stoa/jobs";

const INITIAL_DETAILS: HostJobDetail[] = [
  {
    job: {
      id: "00000000-0000-7000-8000-000000000711",
      name: "매일 PR 리뷰 요약",
      enabled: true,
      path: `${JOBS_DIR}/daily-pr-summary.md`,
      triggers: ["cron: 0 9 * * 1-5"],
      hasGate: false,
      target: `pane:${PANE_ID}`,
      paneId: PANE_ID,
      cwd: "/Users/fixture/stoa",
      workspace: "Stoa",
      nextRunAt: "2026-01-16T09:00:00+09:00",
      lastRunAt: "2026-01-15T09:00:00+09:00",
      lastRunState: "running",
      lastRunSummary: "열린 PR 4건 확인 중",
      activeRuns: 1,
      totalRuns: 12,
    },
    targetKind: "pane",
    overlap: "skip",
    dailyLimit: 5,
    body: "열려 있는 PR의 변경점과 실패한 체크를 요약해 주세요.",
    recentRuns: [
      {
        id: "00000000-0000-7000-8000-000000000721",
        jobId: "00000000-0000-7000-8000-000000000711",
        runNumber: 12,
        triggerKind: "schedule",
        targetKind: "pane",
        state: "running",
        paneId: PANE_ID,
        startedAt: "2026-01-15T09:00:00+09:00",
      },
      {
        id: "00000000-0000-7000-8000-000000000720",
        jobId: "00000000-0000-7000-8000-000000000711",
        runNumber: 11,
        triggerKind: "schedule",
        targetKind: "pane",
        state: "completed",
        paneId: PANE_ID,
        summary: "PR 3건 요약 완료",
        startedAt: "2026-01-14T09:00:00+09:00",
        finishedAt: "2026-01-14T09:01:42+09:00",
      },
    ],
  },
  {
    job: {
      id: "00000000-0000-7000-8000-000000000712",
      name: "릴리스 알림 감시",
      enabled: true,
      path: `${JOBS_DIR}/release-watch.md`,
      triggers: ["every: 30m", "webhook (secret/hmac)"],
      hasGate: true,
      target: "command",
      cwd: "/Users/fixture/stoa",
      nextRunAt: "2026-01-15T11:00:00+09:00",
      lastRunAt: "2026-01-15T10:30:00+09:00",
      lastRunState: "failed",
      lastRunSummary: "exit status 1: upstream timeout",
      activeRuns: 0,
      totalRuns: 8,
    },
    targetKind: "command",
    overlap: "queue",
    dailyLimit: 48,
    gate: {
      command: "check-releases --since-last",
      when: "new",
      timeout: "30s",
    },
    gateState: {
      lastCheckedAt: "2026-01-15T10:30:00+09:00",
      lastOutcome: "triggered",
    },
    webhookAuth: "secret/hmac",
    body: "새 릴리스 태그를 확인하고 배포 상태를 점검합니다.",
    recentRuns: [
      {
        id: "00000000-0000-7000-8000-000000000722",
        jobId: "00000000-0000-7000-8000-000000000712",
        runNumber: 8,
        triggerKind: "webhook",
        targetKind: "command",
        state: "failed",
        summary: "exit status 1: upstream timeout",
        startedAt: "2026-01-15T10:30:00+09:00",
        finishedAt: "2026-01-15T10:30:12+09:00",
      },
    ],
  },
  {
    job: {
      id: "00000000-0000-7000-8000-000000000713",
      name: "배포 후 로그 확인",
      enabled: false,
      path: `${JOBS_DIR}/post-deploy-check.md`,
      triggers: ["manual"],
      hasGate: false,
      target: "open:codex",
      cwd: "/Users/fixture/stoa",
      workspace: "Stoa",
      lastRunAt: "2026-01-14T18:10:00+09:00",
      lastRunState: "skipped",
      lastRunSummary: "no new errors",
      activeRuns: 0,
      totalRuns: 2,
    },
    targetKind: "open",
    overlap: "skip",
    body: "배포 직후 5분간의 서버 에러 로그를 점검해 주세요.",
    recentRuns: [
      {
        id: "00000000-0000-7000-8000-000000000723",
        jobId: "00000000-0000-7000-8000-000000000713",
        runNumber: 2,
        triggerKind: "manual",
        targetKind: "open",
        state: "skipped",
        summary: "no new errors",
        startedAt: "2026-01-14T18:10:00+09:00",
        finishedAt: "2026-01-14T18:10:01+09:00",
      },
    ],
  },
];

const INVALID_FILES: HostInvalidJobFile[] = [
  {
    path: `${JOBS_DIR}/broken-cron.md`,
    error: "invalid cron expression: expected 5 fields",
  },
];

function initialState(): JobsState {
  const value = new URLSearchParams(window.location.search).get("jobsFixtures");
  return value === "empty" || value === "offline" ? value : "default";
}

function makeProjection(daemon: DaemonProjection): Projection {
  return {
    sequence: 1,
    workspaceIndex: { revision: 1, workspaceIds: [WORKSPACE_ID] },
    daemons: { [daemon.id]: daemon },
    workspaces: {
      [WORKSPACE_ID]: {
        id: WORKSPACE_ID,
        daemonId: daemon.id,
        name: "Stoa",
        revision: 1,
        tabIds: [TAB_ID],
      },
    },
    tabs: {
      [TAB_ID]: {
        id: TAB_ID,
        workspaceId: WORKSPACE_ID,
        name: "자동화 대상",
        revision: 1,
        layout: { type: "leaf", paneId: PANE_ID },
        panes: {
          [PANE_ID]: {
            id: PANE_ID,
            content: { type: "rootAgent", provider: "codex" },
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
}

export default function JobsFixture(): Child {
  const mode = signal<JobsState>(initialState());
  const open = signal(true);
  const navigated = signal<string | null>(null);
  const store = signal<HostJobDetail[]>(
    INITIAL_DETAILS.map((entry) => ({
      ...entry,
      job: { ...entry.job },
      recentRuns: [...(entry.recentRuns ?? [])],
    })),
  );

  const daemon = computed<DaemonProjection>(() => ({
    id: HOST_ID,
    name: "개발 Mac",
    revision: 1,
    status: mode() === "offline" ? "offline" : "online",
  }));

  const projection = computed(() => makeProjection(daemon()));

  const summary = computed<HostJobsSummary>(() => {
    if (mode() === "empty") return { total: 0, enabled: 0, running: 0, failed: 0, invalid: 0 };
    const items = store();
    return {
      total: items.length,
      enabled: items.filter((item) => item.job.enabled).length,
      running: items.reduce((acc, item) => acc + (item.job.activeRuns ?? 0), 0),
      failed: items.filter((item) => item.job.lastRunState === "failed").length,
      invalid: INVALID_FILES.length,
    };
  });

  const query = async (_daemonId: string, action: HostJobsAction): Promise<HostJobsResponse> => {
    const currentMode = untrack(mode);
    const items = untrack(store);
    if (action.type === "list") {
      if (currentMode === "empty")
        return { type: "list", jobsDir: JOBS_DIR, jobs: [], invalid: [] };
      return {
        type: "list",
        jobsDir: JOBS_DIR,
        jobs: items.map((item) => ({ ...item.job })),
        invalid: INVALID_FILES,
      };
    }
    if (action.type === "show") {
      const found = items.find((item) => item.job.id === action.jobId);
      if (!found) throw new Error(`작업을 찾을 수 없습니다: ${action.jobId}`);
      return { type: "show", detail: found };
    }
    if (action.type === "setEnabled") {
      const next = items.map((item) =>
        item.job.id === action.jobId
          ? { ...item, job: { ...item.job, enabled: action.enabled } }
          : item,
      );
      const updated = next.find((item) => item.job.id === action.jobId);
      if (!updated) throw new Error(`작업을 찾을 수 없습니다: ${action.jobId}`);
      store.set(next);
      return { type: "setEnabled", job: { ...updated.job } };
    }
    if (action.type === "run") {
      const found = items.find((item) => item.job.id === action.jobId);
      if (!found) throw new Error(`작업을 찾을 수 없습니다: ${action.jobId}`);
      const nextRunNumber = (found.job.totalRuns ?? 0) + 1;
      const run: HostJobRun = {
        id: `00000000-0000-7000-8000-${String(7000 + nextRunNumber).padStart(12, "0")}`,
        jobId: found.job.id,
        runNumber: nextRunNumber,
        triggerKind: "manual",
        targetKind: found.targetKind,
        state: "completed",
        paneId: found.job.paneId,
        summary: "수동 실행 완료",
        startedAt: "2026-01-15T10:35:00+09:00",
        finishedAt: "2026-01-15T10:35:03+09:00",
      };
      const updated: HostJobDetail = {
        ...found,
        job: {
          ...found.job,
          totalRuns: nextRunNumber,
          lastRunAt: run.startedAt,
          lastRunState: run.state,
          lastRunSummary: run.summary,
        },
        recentRuns: [run, ...(found.recentRuns ?? [])],
      };
      store.set(items.map((item) => (item.job.id === action.jobId ? updated : item)));
      return { type: "run", run };
    }
    if (action.type === "delete") {
      if (!items.some((item) => item.job.id === action.jobId)) {
        throw new Error(`작업을 찾을 수 없습니다: ${action.jobId}`);
      }
      store.set(items.filter((item) => item.job.id !== action.jobId));
      return { type: "delete", jobId: action.jobId };
    }
    throw new Error(`알 수 없는 요청: ${String((action as { type?: unknown }).type)}`);
  };

  function selectMode(next: JobsState) {
    mode.set(next);
    open.set(false);
    queueMicrotask(() => open.set(true));
  }

  return (
    <main class="min-h-dvh bg-background p-6 text-foreground">
      <header class="mx-auto mb-4 flex max-w-3xl flex-wrap items-center justify-between gap-3">
        <div class="grid gap-1">
          <h1 class="text-title font-semibold">Host Jobs Fixture</h1>
          <p class="text-meta text-muted-foreground">
            {() =>
              navigated()
                ? `최근 패널 이동: ${navigated()}`
                : "목록·상세·활성 전환·수동 실행·삭제·잘못된 파일 경고를 서버 없이 확인합니다."
            }
          </p>
        </div>
        <div class="flex flex-wrap gap-2">
          {(["default", "empty", "offline"] as const).map((item) => (
            <Button
              variant={() => (mode() === item ? "default" : "outline")}
              size="sm"
              onClick={() => selectMode(item)}
            >
              {item}
            </Button>
          ))}
          <Button variant="outline" size="sm" onClick={() => open.set(true)}>
            대화상자 열기
          </Button>
        </div>
      </header>
      <HostJobsDialog
        open={open}
        onOpenChange={open.set}
        daemon={daemon}
        summary={summary}
        projection={projection}
        query={query}
        onNavigatePane={(workspaceId, target) =>
          navigated.set(`${workspaceId}/${target.tabId}/${target.paneId}`)
        }
      />
    </main>
  );
}
