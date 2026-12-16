import { type Child, onCleanup, signal } from "@stoa/view";
import type {
  AuthStatus,
  HostJobDetail,
  HostJobSummary,
  HostJobsAction,
  HostJobsResponse,
} from "../api";
import type { BootstrapSnapshot } from "../generated/v3-bootstrap.schema";
import type {
  AgentTurnState,
  DaemonConnectionStatus,
  Tab,
} from "../generated/v3-server-message.schema";
import { publishAgentTitle } from "../pane-titles";
import { type Versions, WEB_BUILD } from "../versions";
import { LoadingScreen } from "./app-screens";

/** A development-only page, opened by its query parameter, as in `/?agentFixtures`. */
interface FixturePage {
  param: string;
  loading: string;
  /** Loads the page, a view. */
  load: () => Promise<() => Child>;
}

const viewPage = (module: Promise<{ default: () => Child }>) =>
  module.then((loaded) => loaded.default);

/** Every fixture page, in the order they take precedence. Production builds have none. */
const FIXTURE_PAGES: FixturePage[] = import.meta.env.DEV
  ? [
      {
        param: "keyboardFixtures",
        loading: "Keyboard Fixture를 불러오는 중…",
        load: () => viewPage(import("../components/keyboard-fixture")),
      },
      {
        param: "versionFixtures",
        loading: "Version Fixture를 불러오는 중…",
        load: () => viewPage(import("../components/version-fixture")),
      },
      {
        param: "gitFixtures",
        loading: "Git Fixture를 불러오는 중…",
        load: () => viewPage(import("../components/git-fixture")),
      },
      {
        param: "jobsFixtures",
        loading: "Jobs Fixture를 불러오는 중…",
        load: () => viewPage(import("../components/jobs-fixture")),
      },
      {
        param: "conversationFixtures",
        loading: "Conversation Fixture를 불러오는 중…",
        load: () => viewPage(import("../components/conversation-fixture")),
      },
      {
        param: "shareFixtures",
        loading: "Share Fixture를 불러오는 중…",
        load: () => viewPage(import("../components/share-fixture")),
      },
      {
        param: "accessFixtures",
        loading: "Access Fixture를 불러오는 중…",
        load: () => viewPage(import("../components/access-fixture")),
      },
      {
        param: "agentFixtures",
        loading: "Agent Fixture를 불러오는 중…",
        load: () => viewPage(import("../components/agent-fixture")),
      },
    ]
  : [];

/** Renders the real shell over a fixed snapshot, without a Server; its value picks a Host state,
 * `sleeping`, `questions`, `background` or the dense `many` tree. */
const NAVIGATION_FIXTURES = "navigationFixtures";

export type DevFixture =
  | { kind: "page"; page: FixturePage }
  | { kind: "navigation"; state: string | null };

/** The development fixture this URL asks for; fixture pages take precedence over the navigation
 * fixture. Production builds never return one. */
export function requestedDevFixture(search: string): DevFixture | null {
  if (!import.meta.env.DEV) return null;
  const params = new URLSearchParams(search);
  const page = FIXTURE_PAGES.find((fixture) => params.has(fixture.param));
  if (page) return { kind: "page", page };
  return params.has(NAVIGATION_FIXTURES)
    ? { kind: "navigation", state: params.get(NAVIGATION_FIXTURES) }
    : null;
}

/** Shows the fixture page, with the loading screen while its code loads. */
export function DevFixturePage(props: { page: FixturePage }): Child {
  const Page = signal<(() => Child) | null>(null);
  let active = true;
  onCleanup(() => {
    active = false;
  });
  void props.page.load().then((loaded) => {
    if (active) Page.set(loaded);
  });
  return () => {
    const Loaded = Page();
    return Loaded ? <Loaded /> : <LoadingScreen label={props.page.loading} />;
  };
}

/** The shell props that render the navigation fixture in the given state. */
export function navigationFixtureShell(state: string | null) {
  const status: DaemonConnectionStatus =
    state === "reconnecting"
      ? "reconnecting"
      : state === "sleeping" || state === "offline"
        ? "offline"
        : "online";
  const outdatedHosts = state === "outdatedHosts";
  const jobsFixture = state === "jobs";
  const hostId = fixtureId(1);
  const fixtureJobs = jobsFixture ? navigationFixtureJobs(hostId) : null;
  const initialVersions: Versions | undefined = outdatedHosts
    ? {
        server: WEB_BUILD,
        web: WEB_BUILD,
        latestDaemon: { version: "0.2.250", checkedAt: 1_793_000_000 },
        daemons: {
          [hostId]: {
            version: "0.2.250",
            update: "current",
            maintenance: null,
            activity: { activeAgents: 1, terminals: 3 },
            hosts: [
              {
                kind: "agent",
                version: "0.2.250",
                generation: 99,
                targetGeneration: 99,
                compatibleGeneration: 84,
                update: "automatic",
                waiting: { reason: "openPanes", paneCount: 2, since: 1_793_000_000 },
              },
              {
                kind: "terminal",
                version: "0.2.248",
                generation: 7,
                targetGeneration: 8,
                update: "deferred",
              },
            ],
          },
        },
      }
    : state === "webUpdate"
      ? {
          server: WEB_BUILD,
          web: { ...WEB_BUILD, version: `${WEB_BUILD.version}-next`, fingerprint: "next" },
          latestDaemon: null,
          daemons: {},
        }
      : undefined;
  return {
    auth: {
      authenticated: true,
      device: {
        id: fixtureId(300),
        name: "Fixture",
        notifyAll: false,
        agentNotificationDefault: { mode: "all", revision: 0 },
        kind: "device",
        createdAt: "2026-01-01T00:00:00.000Z",
        lastActiveAt: "2026-01-01T00:00:00.000Z",
        current: true,
        own: true,
      },
    } satisfies AuthStatus,
    initialSnapshot:
      state === "empty"
        ? {
            sequence: 1,
            workspaceIndex: { revision: 0, workspaceIds: [] },
            daemons: [],
            workspaces: [],
            tabs: [],
          }
        : state === "many"
          ? manyNavigationWorkspaces(hostId)
          : navigationFixtureSnapshot(
              status,
              state === "sleeping",
              state === "questions",
              state === "background",
              state === "daemons",
              state === "preview",
              outdatedHosts,
              state === "agentRecovery",
              state === "muted",
              jobsFixture,
            ),
    ...(initialVersions ? { initialVersions } : {}),
    ...(fixtureJobs
      ? {
          initialHostJobs: { [hostId]: fixtureJobs.jobs },
          hostJobsQuery: fixtureJobs.query,
        }
      : {}),
    connect: false,
    previewPanes: status !== "online" || outdatedHosts || state === "muted" || jobsFixture,
  };
}

const fixtureId = (index: number) => `00000000-0000-7000-8000-${String(index).padStart(12, "0")}`;

function manyNavigationWorkspaces(hostId: string): BootstrapSnapshot {
  const areas = [
    "데스크톱 앱",
    "모바일 클라이언트",
    "서버 운영",
    "에이전트 런타임",
    "디자인 시스템",
    "배포 자동화",
    "고객 지원",
    "개발 문서",
  ];
  const tasks = [
    "키보드 탐색과 포커스 이동 시나리오 검증",
    "연결이 끊긴 뒤 작업 상태가 복구되는지 확인",
    "릴리스 후보의 오류 메시지와 접근성 점검",
    "작업 내역과 알림 처리 흐름의 회귀 테스트 정리",
    "다음 배포에 포함할 변경 사항과 작업 순서 검토",
  ];
  const states = ["running", "completed", "completed", "running", "failed", "idle"] as const;
  const tabs: Tab[] = [];
  const agentStatuses: NonNullable<BootstrapSnapshot["agentStatuses"]> = [];
  const commands: NonNullable<BootstrapSnapshot["terminalCommands"]>[number]["commands"] = [];
  const directories: NonNullable<BootstrapSnapshot["terminalDirectories"]>[number]["directories"] =
    [];
  const workspaces = areas.flatMap((area, areaIndex) =>
    tasks.map((task, taskIndex) => {
      const index = areaIndex * tasks.length + taskIndex;
      const id = fixtureId(1000 + index);
      const workspaceTitle = `${area}: ${task}`;
      const tabCount = index % 10 === 0 ? 3 : index % 7 === 0 ? 2 : 1;
      const tabIds = Array.from({ length: tabCount }, (_, tabIndex) => {
        const tabId = fixtureId(2000 + index * 3 + tabIndex);
        const tabTitle =
          index === 0
            ? `${workspaceTitle}: ${tasks[tabIndex + 1]}`
            : `${area}: ${tasks[(taskIndex + tabIndex) % tasks.length]}`;
        const paneCount = tabIndex === 0 && index % 5 === 0 ? 2 + ((index / 5 + 1) % 3) : 1;
        const panes = Array.from({ length: paneCount }, (_, paneIndex): Tab["panes"][string] => {
          const paneId = fixtureId(3000 + index * 12 + tabIndex * 4 + paneIndex);
          const sample = index + tabIndex + paneIndex;
          if ((paneCount > 1 && paneIndex === 1) || sample % 7 === 6) {
            commands.push({ paneId, command: sample % 2 ? "bun" : "cargo" });
            directories.push({ paneId, directory: `~/작업/${area} 통합 테스트와 결과 검증` });
            return { id: paneId, content: { type: "terminal" } };
          }
          const stateIndex =
            index === 0 && tabIndex === 0 && paneIndex === 2 ? 3 : sample % states.length;
          const state = states[stateIndex];
          if (state === undefined) throw new Error("Missing navigation fixture Agent state");
          agentStatuses.push({
            paneId,
            state,
            read: stateIndex === 2,
            pendingQuestion: stateIndex === 3,
            ...(state === "completed" || state === "failed"
              ? { completionKey: `${paneId}:turn` }
              : {}),
          });
          publishAgentTitle(
            paneId,
            index === 0
              ? `${tabTitle}: ${paneIndex === 0 ? "키보드 포커스 순서 확인" : "현재 선택 표시 확인"}`
              : `${area}: ${tasks[(taskIndex + tabIndex + paneIndex) % tasks.length]}`,
          );
          return {
            id: paneId,
            content: { type: "rootAgent", provider: sample % 2 ? "claude" : "codex" },
          };
        });
        const layout = panes
          .map((pane): Tab["layout"] => ({ type: "leaf", paneId: pane.id }))
          .reduceRight((second, first, index) => ({
            type: "split",
            axis: index % 2 ? "vertical" : "horizontal",
            ratio: 5000,
            first,
            second,
          }));
        tabs.push({
          id: tabId,
          workspaceId: id,
          name: tabTitle,
          revision: 0,
          layout,
          panes: Object.fromEntries(panes.map((pane) => [pane.id, pane])),
        });
        return tabId;
      });
      return { id, daemonId: hostId, name: workspaceTitle, revision: 0, tabIds };
    }),
  );
  onCleanup(() => {
    for (const { paneId } of agentStatuses) publishAgentTitle(paneId, null);
  });
  return {
    sequence: 1,
    workspaceIndex: { revision: 0, workspaceIds: workspaces.map(({ id }) => id) },
    daemons: [{ id: hostId, name: "개발 Mac", revision: 0, status: "online" }],
    workspaces,
    tabs,
    agentStatuses,
    terminalCommands: [{ daemonId: hostId, commands }],
    terminalDirectories: [{ daemonId: hostId, directories }],
  };
}

function navigationFixtureJobs(hostId: string): {
  jobs: HostJobSummary[];
  query: (daemonId: string, action: HostJobsAction) => Promise<HostJobsResponse>;
} {
  const jobsDir = "/Users/fixture/.config/stoa/jobs";
  const a1 = fixtureId(100);
  const a2 = fixtureId(101);
  const a3 = fixtureId(102);
  const a5 = fixtureId(104);
  const details: HostJobDetail[] = [
    {
      job: {
        id: fixtureId(701),
        name: "PR 코멘트 모니터링",
        enabled: true,
        path: `${jobsDir}/pr-comments.md`,
        triggers: ["every: 30m"],
        hasGate: true,
        target: `pane:${a1}`,
        paneId: a1,
        cwd: "/Users/fixture/src/stoa",
        workspace: "Stoa",
        nextRunAt: "2026-01-15T11:00:00+09:00",
        lastRunAt: "2026-01-15T10:30:00+09:00",
        lastRunState: "running",
        lastRunSummary: "새 리뷰 코멘트 2건 확인 중",
        activeRuns: 1,
        totalRuns: 18,
      },
      targetKind: "pane",
      overlap: "skip",
      dailyLimit: 24,
      gate: { command: "gh pr view --json comments", when: "changed", timeout: "30s" },
      body: "새 리뷰 코멘트가 있으면 수정이 필요한 항목만 정리해 줘.",
      recentRuns: [
        {
          id: fixtureId(751),
          jobId: fixtureId(701),
          runNumber: 18,
          triggerKind: "schedule",
          targetKind: "pane",
          state: "running",
          paneId: a1,
          startedAt: "2026-01-15T10:30:00+09:00",
        },
      ],
    },
    {
      job: {
        id: fixtureId(702),
        name: "완료 후 테스트 요약",
        enabled: true,
        path: `${jobsDir}/post-turn-tests.md`,
        triggers: [`pane: ${a1} (finished)`],
        hasGate: false,
        target: "command",
        cwd: "/Users/fixture/src/stoa",
        lastRunAt: "2026-01-15T10:12:00+09:00",
        lastRunState: "completed",
        lastRunSummary: "52 tests passed",
        activeRuns: 0,
        totalRuns: 9,
      },
      targetKind: "command",
      command: "mise run verify --fast",
      overlap: "skip",
      body: "",
      recentRuns: [
        {
          id: fixtureId(752),
          jobId: fixtureId(702),
          runNumber: 9,
          triggerKind: "pane",
          triggerDetail: `${a1} (finished)`,
          targetKind: "command",
          state: "completed",
          exitCode: 0,
          summary: "52 tests passed",
          startedAt: "2026-01-15T10:12:00+09:00",
          finishedAt: "2026-01-15T10:12:14+09:00",
        },
      ],
    },
    {
      job: {
        id: fixtureId(703),
        name: "매일 PR 리뷰 요약",
        enabled: true,
        path: `${jobsDir}/daily-pr-summary.md`,
        triggers: ["cron: 0 9 * * 1-5"],
        hasGate: false,
        target: `pane:${a2}`,
        paneId: a2,
        cwd: "/Users/fixture/src/stoa",
        workspace: "Stoa",
        nextRunAt: "2026-01-16T09:00:00+09:00",
        lastRunAt: "2026-01-15T09:00:00+09:00",
        lastRunState: "completed",
        lastRunSummary: "열린 PR 3건 요약 완료",
        activeRuns: 0,
        totalRuns: 12,
      },
      targetKind: "pane",
      overlap: "skip",
      dailyLimit: 5,
      body: "열려 있는 PR의 변경점과 실패한 체크를 요약해 주세요.",
      recentRuns: [
        {
          id: fixtureId(753),
          jobId: fixtureId(703),
          runNumber: 12,
          triggerKind: "schedule",
          targetKind: "pane",
          state: "completed",
          paneId: a2,
          summary: "열린 PR 3건 요약 완료",
          startedAt: "2026-01-15T09:00:00+09:00",
          finishedAt: "2026-01-15T09:01:28+09:00",
        },
      ],
    },
    {
      job: {
        id: fixtureId(704),
        name: "배포 후 헬스체크",
        enabled: true,
        path: `${jobsDir}/post-deploy-health.md`,
        triggers: ["every: 15m"],
        hasGate: false,
        target: `pane:${a3}`,
        paneId: a3,
        cwd: "/Users/fixture/src/stoa",
        workspace: "Stoa",
        nextRunAt: "2026-01-15T10:45:00+09:00",
        lastRunAt: "2026-01-15T10:30:00+09:00",
        lastRunState: "failed",
        lastRunError: "health endpoint returned 502",
        activeRuns: 0,
        totalRuns: 7,
      },
      targetKind: "pane",
      overlap: "skip",
      body: "프로덕션 헬스체크 실패 원인을 확인하고 보고해 줘.",
      recentRuns: [
        {
          id: fixtureId(754),
          jobId: fixtureId(704),
          runNumber: 7,
          triggerKind: "schedule",
          targetKind: "pane",
          state: "failed",
          paneId: a3,
          error: "health endpoint returned 502",
          startedAt: "2026-01-15T10:30:00+09:00",
          finishedAt: "2026-01-15T10:30:11+09:00",
        },
      ],
    },
    {
      job: {
        id: fixtureId(705),
        name: "주간 문서 정리",
        enabled: false,
        path: `${jobsDir}/weekly-docs.md`,
        triggers: ["cron: 0 10 * * 1"],
        hasGate: false,
        target: `pane:${a5}`,
        paneId: a5,
        cwd: "/Users/fixture/src/stoa",
        workspace: "Personal",
        lastRunAt: "2026-01-12T10:00:00+09:00",
        lastRunState: "completed",
        lastRunSummary: "변경 없음",
        activeRuns: 0,
        totalRuns: 4,
      },
      targetKind: "pane",
      overlap: "skip",
      body: "이번 주 바뀐 문서를 정리해 줘.",
      recentRuns: [],
    },
  ];

  const query = async (_daemonId: string, action: HostJobsAction): Promise<HostJobsResponse> => {
    if (action.type === "list") {
      return {
        type: "list",
        jobsDir,
        jobs: details.map((entry) => ({ ...entry.job })),
        invalid: [],
      };
    }
    if (action.type === "show") {
      const found = details.find((entry) => entry.job.id === action.jobId);
      if (!found) throw new Error(`작업을 찾을 수 없습니다: ${action.jobId}`);
      return { type: "show", detail: found };
    }
    if (action.type === "setEnabled") {
      const found = details.find((entry) => entry.job.id === action.jobId);
      if (!found) throw new Error(`작업을 찾을 수 없습니다: ${action.jobId}`);
      found.job = { ...found.job, enabled: action.enabled };
      return { type: "setEnabled", job: { ...found.job } };
    }
    if (action.type === "run") {
      const found = details.find((entry) => entry.job.id === action.jobId);
      if (!found) throw new Error(`작업을 찾을 수 없습니다: ${action.jobId}`);
      const nextNum = (found.job.totalRuns ?? 0) + 1;
      const run = {
        id: `${hostId.slice(0, 24)}${String(800 + nextNum).padStart(12, "0")}`,
        jobId: found.job.id,
        runNumber: nextNum,
        triggerKind: "manual",
        targetKind: found.targetKind,
        state: "completed",
        paneId: found.job.paneId,
        summary: "수동 실행 완료",
        startedAt: "2026-01-15T10:35:00+09:00",
        finishedAt: "2026-01-15T10:35:04+09:00",
      };
      found.job = {
        ...found.job,
        totalRuns: nextNum,
        lastRunAt: run.startedAt,
        lastRunState: run.state,
        lastRunSummary: run.summary,
        lastRunError: undefined,
      };
      found.recentRuns = [run, ...(found.recentRuns ?? [])];
      return { type: "run", run };
    }
    if (action.type === "delete") {
      const index = details.findIndex((entry) => entry.job.id === action.jobId);
      if (index === -1) throw new Error(`작업을 찾을 수 없습니다: ${action.jobId}`);
      details.splice(index, 1);
      return { type: "delete", jobId: action.jobId };
    }
    throw new Error(`알 수 없는 요청: ${String((action as { type?: unknown }).type)}`);
  };

  return {
    jobs: details.map((entry) => ({ ...entry.job })),
    query,
  };
}

function navigationFixtureSnapshot(
  status: DaemonConnectionStatus = "online",
  sleeping = false,
  pendingQuestion = false,
  background = false,
  multipleDaemons = false,
  hostPreviewEnabled = false,
  outdatedHosts = false,
  agentRecovery = false,
  muted = false,
  withJobs = false,
): BootstrapSnapshot {
  const hostId = fixtureId(1);
  const remoteHostId = fixtureId(12);
  const emptyHostId = fixtureId(13);
  const workspaceIds = [fixtureId(2), fixtureId(3), fixtureId(10)] as const;
  const tabIds = [4, 5, 6, 7, 8, 9].map(fixtureId);
  const agentIds = [100, 101, 102, 103, 104, 105].map(fixtureId);
  const terminalIds = [20, 21, 22].map(fixtureId);
  const gitIds = [30, 31].map(fixtureId);
  const subagentId = fixtureId(40);
  // Stoa ends with an answer the user has read and handled.
  const handledTabId = fixtureId(11);
  type FixturePane = Tab["panes"][string];
  const agent = (
    id: string,
    provider = "codex",
    origin?: Extract<FixturePane["content"], { type: "rootAgent" }>["origin"],
  ): FixturePane => ({
    id,
    content: { type: "rootAgent", provider, ...(origin ? { origin } : {}) },
  });
  const terminal = (id: string): FixturePane => ({ id, content: { type: "terminal" } });
  const git = (id: string): FixturePane => ({ id, content: { type: "git", path: "~/stoa" } });
  const leaf = (paneId: string): Tab["layout"] => ({ type: "leaf", paneId });
  const split = (
    axis: "horizontal" | "vertical",
    first: Tab["layout"],
    second: Tab["layout"],
  ): Tab["layout"] => ({ type: "split", axis, ratio: 5000, first, second });
  const tabFixture = (
    index: number | string,
    workspaceId: string,
    name: string,
    layout: Tab["layout"],
    panes: FixturePane[],
  ): Tab => ({
    id: typeof index === "string" ? index : (tabIds[index] ?? ""),
    workspaceId,
    name,
    revision: 0,
    layout,
    panes: Object.fromEntries(panes.map((pane) => [pane.id, pane])),
  });
  const [a1 = "", a2 = "", a3 = "", a4 = "", a5 = "", a6 = ""] = agentIds;
  const [t1 = "", t2 = "", t3 = ""] = terminalIds;
  const [g1 = "", g2 = ""] = gitIds;
  const tabs = [
    tabFixture(
      0,
      workspaceIds[0],
      "사이드바 개선",
      split("horizontal", leaf(a1), split("vertical", leaf(t1), leaf(g1))),
      [agent(a1), terminal(t1), git(g1)],
    ),
    tabFixture(1, workspaceIds[0], "브라우저 QA", leaf(a2), [
      agent(a2, "claude", withJobs ? { type: "agent", paneId: a1 } : undefined),
    ]),
    tabFixture(2, workspaceIds[0], "Terminal", leaf(t2), [terminal(t2)]),
    tabFixture(
      3,
      workspaceIds[0],
      "Agent 병렬 작업",
      split("horizontal", leaf(a3), split("horizontal", leaf(a4), leaf(subagentId))),
      [
        agent(a3),
        agent(a4, "grok", withJobs ? { type: "assistant" } : undefined),
        {
          id: subagentId,
          content: {
            type: "subagentProjection",
            parentPaneId: a3,
            provider: "codex",
            providerSubagentId: "fixture-subagent",
          },
        },
      ],
    ),
    tabFixture(4, workspaceIds[1], "문서 정리", split("vertical", leaf(a5), leaf(t3)), [
      agent(
        a5,
        "codex",
        withJobs
          ? { type: "job", jobId: "fixture-job-daily", jobName: "매일 아침 리포트" }
          : undefined,
      ),
      terminal(t3),
    ]),
    tabFixture(5, workspaceIds[1], "Git", leaf(g2), [git(g2)]),
    tabFixture(handledTabId, workspaceIds[0], "업스트림 확인", leaf(a6), [agent(a6)]),
  ];
  const states: Record<string, AgentTurnState> = {
    [a1]: "running",
    [a2]: "completed",
    [a3]: "completed",
    [a4]: agentRecovery ? "recovering" : "idle",
    [a5]: "failed",
    [a6]: "completed",
  };
  const completionTimes = new Map([
    [a3, Date.parse("2026-01-15T10:00:00+09:00")],
    [a2, Date.parse("2026-01-15T10:05:00+09:00")],
    [a5, Date.parse("2026-01-15T10:10:00+09:00")],
    [a6, Date.parse("2026-01-15T10:15:00+09:00")],
  ]);
  return {
    sequence: 1,
    workspaceIndex: {
      revision: 0,
      workspaceIds: [...workspaceIds],
    },
    daemons: [
      { id: hostId, name: "개발 Mac", revision: 0, status, sleeping },
      ...(multipleDaemons
        ? ([
            { id: remoteHostId, name: "홈 서버", revision: 0, status: "online" },
            { id: emptyHostId, name: "테스트 Mac", revision: 0, status: "online" },
          ] satisfies BootstrapSnapshot["daemons"])
        : []),
    ],
    workspaces: [
      {
        id: workspaceIds[0],
        daemonId: hostId,
        name: "Stoa",
        revision: 0,
        tabIds: [...tabIds.slice(0, 4), handledTabId],
      },
      {
        id: workspaceIds[1],
        daemonId: multipleDaemons ? remoteHostId : hostId,
        name: "Personal",
        revision: 0,
        tabIds: tabIds.slice(4, 6),
      },
      { id: workspaceIds[2], daemonId: hostId, name: "Workspace 3", revision: 0, tabIds: [] },
    ],
    tabs,
    agentStatuses: Object.entries(states).map(([paneId, state]) => ({
      paneId,
      state,
      read: paneId === a3 || paneId === a6,
      // The read answer still waits on the user; the last one is handled.
      handled: paneId === a6,
      ...(muted && (paneId === a1 || paneId === a4) ? { notifications: "questions" as const } : {}),
      ...(state === "completed" || state === "failed" ? { completionKey: `${paneId}:turn` } : {}),
      completedAt: completionTimes.get(paneId),
      runningSince: paneId === a1 ? Date.now() - 7 * 60_000 : undefined,
      pendingQuestion: pendingQuestion && paneId === a1,
      pendingQuestionSince: pendingQuestion && paneId === a1 ? Date.now() - 3 * 60_000 : undefined,
      // The unread answer shows a bold wait; the read one and the idle Agent a muted one.
      ...(background && [a2, a3, a4].includes(paneId)
        ? {
            backgroundTasks: [
              { id: `${paneId}:tests`, kind: "local_bash", description: "Run the test suite" },
              ...(paneId === a4
                ? [{ id: `${paneId}:review`, kind: "local_agent", description: "Review the diff" }]
                : []),
            ],
          }
        : {}),
      ...(outdatedHosts && paneId === a1
        ? {
            hostUpdate: {
              generation: 98,
              targetGeneration: 99,
              compatible: true,
              canMove: true,
              resumable: true,
            },
          }
        : outdatedHosts && paneId === a2
          ? {
              hostUpdate: {
                generation: 83,
                targetGeneration: 99,
                compatible: false,
                canMove: true,
                resumable: true,
              },
            }
          : {}),
    })),
    terminalCommands: [
      {
        daemonId: hostId,
        commands: [
          { paneId: t1, command: "bun" },
          { paneId: t2, command: "cargo" },
        ],
      },
    ],
    terminalDirectories: [
      {
        daemonId: hostId,
        directories: [
          { paneId: t1, directory: "~/Develop/stoa" },
          { paneId: t2, directory: "~" },
        ],
      },
    ],
    // Codex and Claude are installed, Kimi is turned off, Copilot is missing and Grok was
    // added by its command; the menus offer only what the Host can start.
    hostAgents: [
      {
        daemonId: hostId,
        inventory: {
          titles: { enabled: false, agent: "codex", effort: "low" },
          agents: [
            { id: "claude", label: "Claude", enabled: true, available: true, custom: false },
            { id: "codex", label: "Codex", enabled: true, available: true, custom: false },
            { id: "copilot", label: "Copilot", enabled: true, available: false, custom: false },
            {
              id: "kimi",
              label: "Kimi",
              enabled: false,
              available: true,
              custom: true,
              command: ["kimi", "acp"],
            },
            {
              id: "grok",
              label: "Grok",
              enabled: true,
              available: true,
              custom: true,
              command: ["grok", "agent", "stdio"],
            },
          ],
        },
      },
    ],
    ...(withJobs
      ? {
          hostJobs: [
            {
              daemonId: hostId,
              summary: { total: 5, enabled: 4, running: 1, failed: 1, invalid: 0 },
            },
          ],
        }
      : {}),
    ...(hostPreviewEnabled ? { hostPreviewEnabled: true } : {}),
  };
}
