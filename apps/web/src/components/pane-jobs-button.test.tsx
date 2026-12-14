// @vitest-environment jsdom
import { mount, signal } from "@stoa/view";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { HostJobSummary, HostJobsResponse } from "../api";
import type { DaemonProjection } from "../generated/v3-server-message.schema";
import { HostJobsProvider } from "../pane-jobs";
import { act } from "../test-support/act";
import { PaneJobsButton } from "./pane-jobs-button";

const HOST_ID = "019a0000-0000-7000-8000-000000000001";
const PANE_ID = "019a0000-0000-7000-8000-000000000010";

const daemon: DaemonProjection = {
  id: HOST_ID,
  name: "Mac Studio",
  revision: 0,
  status: "online",
};

const sampleJob: HostJobSummary = {
  id: "019a0000-0000-7000-8000-000000000100",
  name: "매일 PR 리뷰 요약",
  enabled: true,
  path: "/Users/test/.config/stoa/jobs/pr.md",
  triggers: ["cron: 0 9 * * 1-5"],
  hasGate: false,
  target: `pane:${PANE_ID}`,
  paneId: PANE_ID,
  nextRunAt: "2026-01-16T09:00:00+09:00",
  lastRunAt: "2026-01-15T09:00:00+09:00",
  lastRunState: "completed",
  lastRunSummary: "PR 3건 요약 완료",
  activeRuns: 0,
  totalRuns: 5,
};

let cleanup: (() => void) | null = null;

afterEach(() => {
  cleanup?.();
  cleanup = null;
  document.body.innerHTML = "";
});

describe("PaneJobsButton", () => {
  test("renders nothing when no automation is linked to the Pane", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    await act(() => {
      cleanup = mount(
        () => (
          <HostJobsProvider
            daemons={{ [HOST_ID]: daemon }}
            summaries={{}}
            initialJobs={{ [HOST_ID]: [] }}
            onOpenJobs={() => {}}
          >
            <PaneJobsButton daemonId={HOST_ID} daemonStatus="online" paneId={PANE_ID} />
          </HostJobsProvider>
        ),
        host,
      );
    });
    expect(host.querySelector(".pane-jobs-button")).toBeNull();
  });

  test("shows linked automation chip, toggles enabled, runs now, and jumps to detail", async () => {
    const onOpenJobs = vi.fn();
    let enabledState = true;
    const query = vi.fn(
      async (
        _daemonId: string,
        action: { type: string; enabled?: boolean },
      ): Promise<HostJobsResponse> => {
        if (action.type === "setEnabled") {
          enabledState = Boolean(action.enabled);
          return { type: "setEnabled", job: { ...sampleJob, enabled: enabledState } };
        }
        if (action.type === "run") {
          return {
            type: "run",
            run: {
              id: "019a0000-0000-7000-8000-000000000201",
              jobId: sampleJob.id,
              runNumber: 6,
              triggerKind: "manual",
              targetKind: "pane",
              state: "running",
              paneId: PANE_ID,
              startedAt: "2026-01-15T10:35:00+09:00",
            },
          };
        }
        if (action.type === "list") {
          return {
            type: "list",
            jobsDir: "/Users/test/.config/stoa/jobs",
            jobs: [{ ...sampleJob, enabled: enabledState }],
            invalid: [],
          };
        }
        throw new Error(`unexpected action ${action.type}`);
      },
    );

    const host = document.createElement("div");
    document.body.append(host);
    await act(() => {
      cleanup = mount(
        () => (
          <HostJobsProvider
            daemons={{ [HOST_ID]: daemon }}
            summaries={{}}
            initialJobs={{ [HOST_ID]: [sampleJob] }}
            query={query}
            onOpenJobs={onOpenJobs}
          >
            <PaneJobsButton daemonId={HOST_ID} daemonStatus="online" paneId={PANE_ID} />
          </HostJobsProvider>
        ),
        host,
      );
    });

    const chip = host.querySelector<HTMLButtonElement>(".pane-jobs-button");
    expect(chip).not.toBeNull();
    expect(chip?.textContent).toContain("매일 PR 리뷰 요약");

    await act(() => chip?.click());
    const popover = document.querySelector<HTMLElement>('[data-slot="popover-content"]');
    expect(popover).not.toBeNull();
    expect(popover?.textContent).toContain("연결된 자동화");
    expect(popover?.textContent).toContain("이 패널에 전송");

    const toggle = popover?.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="매일 PR 리뷰 요약 활성화"]',
    );
    await act(() => toggle?.click());
    expect(query).toHaveBeenCalledWith(HOST_ID, {
      type: "setEnabled",
      jobId: sampleJob.id,
      enabled: false,
    });

    const runBtn = popover?.querySelector<HTMLButtonElement>(
      'button[aria-label="매일 PR 리뷰 요약 지금 실행"]',
    );
    await act(() => runBtn?.click());
    expect(query).toHaveBeenCalledWith(HOST_ID, {
      type: "run",
      jobId: sampleJob.id,
      skipGate: false,
    });

    const detailBtn = popover?.querySelector<HTMLButtonElement>(
      'button[aria-label="매일 PR 리뷰 요약 상세 보기"]',
    );
    await act(() => detailBtn?.click());
    expect(onOpenJobs).toHaveBeenCalledWith(sampleJob.id);
  });

  test("refetches linked jobs when a Host reconnects with unchanged summary counts", async () => {
    let jobName = "매일 PR 리뷰 요약";
    const query = vi.fn(
      async (): Promise<HostJobsResponse> => ({
        type: "list",
        jobsDir: "/Users/test/.config/stoa/jobs",
        jobs: [{ ...sampleJob, name: jobName }],
        invalid: [],
      }),
    );
    const daemons = signal<Record<string, DaemonProjection>>({ [HOST_ID]: daemon });
    const summaries = signal({
      [HOST_ID]: { total: 1, enabled: 1, running: 0, failed: 0, invalid: 0 },
    });
    const host = document.createElement("div");
    document.body.append(host);
    await act(async () => {
      cleanup = mount(
        () => (
          <HostJobsProvider
            daemons={daemons}
            summaries={summaries}
            enabled={true}
            query={query}
            onOpenJobs={() => {}}
          >
            <PaneJobsButton
              daemonId={HOST_ID}
              daemonStatus={() => daemons()[HOST_ID]?.status ?? "offline"}
              paneId={PANE_ID}
            />
          </HostJobsProvider>
        ),
        host,
      );
    });
    expect(query).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".pane-jobs-button")?.textContent).toContain("매일 PR 리뷰 요약");

    jobName = "리뷰 요약 (갱신됨)";
    await act(async () => {
      daemons.set({ [HOST_ID]: { ...daemon, status: "offline" } });
    });
    await act(async () => {
      daemons.set({ [HOST_ID]: { ...daemon, status: "online" } });
    });
    expect(query).toHaveBeenCalledTimes(2);
    expect(host.querySelector(".pane-jobs-button")?.textContent).toContain("리뷰 요약 (갱신됨)");
  });
});
