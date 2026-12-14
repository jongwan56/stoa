import { describe, expect, test } from "vitest";
import type { HostJobSummary } from "./api";
import { linkedJobsForPane, paneJobRoleLabel, paneJobsIndicator } from "./pane-jobs";

const PANE_1 = "019a0000-0000-7000-8000-000000000010";
const PANE_2 = "019a0000-0000-7000-8000-000000000020";

function makeJob(overrides: Partial<HostJobSummary> = {}): HostJobSummary {
  return {
    id: "019a0000-0000-7000-8000-000000000100",
    name: "매일 PR 리뷰",
    enabled: true,
    path: "/tmp/jobs/pr.md",
    triggers: ["cron: 0 9 * * 1-5"],
    hasGate: false,
    target: `pane:${PANE_1}`,
    paneId: PANE_1,
    activeRuns: 0,
    totalRuns: 2,
    ...overrides,
  };
}

describe("pane-jobs", () => {
  test("matches target:pane and paneTrigger jobs while ignoring target:open and command jobs", () => {
    const jobs: HostJobSummary[] = [
      makeJob({ id: "j-open", name: "새 패널 열기", target: "open:claude", paneId: PANE_1 }),
      makeJob({ id: "j-cmd", name: "명령 실행", target: "command", paneId: undefined }),
      makeJob({ id: "j-other", name: "다른 패널", target: `pane:${PANE_2}`, paneId: PANE_2 }),
      makeJob({
        id: "j-trigger",
        name: "완료 후 테스트",
        target: "command",
        paneId: undefined,
        triggers: [`pane: ${PANE_1} (finished)`],
      }),
      makeJob({
        id: "j-target-running",
        name: "코멘트 감시",
        target: `pane:${PANE_1}`,
        paneId: PANE_1,
        activeRuns: 1,
      }),
      makeJob({
        id: "j-both",
        name: "양쪽 연결",
        target: `pane:${PANE_1}`,
        paneId: PANE_1,
        triggers: [`pane: ${PANE_1} (approval)`],
        enabled: false,
      }),
    ];

    const links = linkedJobsForPane(jobs, PANE_1);
    expect(links.map((l) => l.job.id)).toEqual(["j-target-running", "j-trigger", "j-both"]);
    expect(links.map((l) => paneJobRoleLabel(l))).toEqual([
      "이 패널에 전송",
      "완료 시 실행",
      "이 패널에 전송 · 승인 요청 시 실행",
    ]);
  });

  test("computes quiet chip labels and tones for active, running, error, and disabled links", () => {
    const active = linkedJobsForPane([makeJob()], PANE_1);
    expect(paneJobsIndicator(active)).toEqual({
      tone: "active",
      chipLabel: "매일 PR 리뷰",
      tooltip: "연결된 자동화 · 매일 PR 리뷰",
    });

    const disabled = linkedJobsForPane([makeJob({ enabled: false })], PANE_1);
    expect(paneJobsIndicator(disabled)).toEqual({
      tone: "muted",
      chipLabel: "매일 PR 리뷰",
      tooltip: "연결된 자동화 · 매일 PR 리뷰 · 비활성",
    });

    const failed = linkedJobsForPane([makeJob({ lastRunState: "failed" })], PANE_1);
    expect(paneJobsIndicator(failed).tone).toBe("error");

    const multiRunning = linkedJobsForPane(
      [
        makeJob({ id: "j1", name: "첫 번째", activeRuns: 1 }),
        makeJob({ id: "j2", name: "두 번째", lastRunState: "failed" }),
      ],
      PANE_1,
    );
    expect(paneJobsIndicator(multiRunning)).toEqual({
      tone: "running",
      chipLabel: "자동화 2",
      tooltip: "연결된 자동화 2개 · 실행 중 1 · 오류 1 · 활성 2/2",
    });
  });
});
