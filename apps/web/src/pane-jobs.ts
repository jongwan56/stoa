import {
  type Child,
  createContext,
  effect,
  type MaybeAccessor,
  onCleanup,
  read,
  readContext,
  signal,
  untrack,
} from "@stoa/view";
import { locale, text } from "@/i18n/text";
import { api, type HostJobSummary } from "./api";
import type { DaemonProjection, HostJobsSummary } from "./generated/v3-server-message.schema";

export type PaneJobRole = "target" | "trigger";

export interface PaneJobLink {
  job: HostJobSummary;
  roles: readonly PaneJobRole[];
  triggerEvents: readonly string[];
}

export interface PaneJobsIndicator {
  tone: "running" | "error" | "active" | "muted";
  chipLabel: string;
  tooltip: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function paneTriggerEvents(triggers: readonly string[] | undefined, paneId: string): string[] {
  if (!triggers?.length) return [];
  const pattern = new RegExp(`^pane:\\s*${escapeRegExp(paneId)}\\s*(?:\\(([^)]+)\\))?$`);
  const events: string[] = [];
  for (const raw of triggers) {
    const match = pattern.exec(raw.trim());
    if (match) events.push(match[1]?.trim() || "finished");
  }
  return events;
}

function jobTargetsPane(job: HostJobSummary, paneId: string): boolean {
  if (!job.target.startsWith("pane:")) return false;
  if (job.paneId) return job.paneId === paneId;
  return job.target.slice("pane:".length).trim() === paneId;
}

function linkRank(link: PaneJobLink): number {
  const { job } = link;
  if ((job.activeRuns ?? 0) > 0) return 0;
  if (job.lastRunState === "failed" && job.enabled) return 1;
  if (job.enabled) return 2;
  if (job.lastRunState === "failed") return 3;
  return 4;
}

/**
 * Returns active-relationship jobs linked to a Pane: jobs whose target sends messages to the Pane
 * (`target: pane`) and jobs watching the Pane's turn/approval events (`paneTrigger`).
 * `target: open` jobs that merely opened the Pane in the past are intentionally excluded.
 */
export function linkedJobsForPane(
  jobs: readonly HostJobSummary[] | undefined,
  paneId: string,
): PaneJobLink[] {
  if (!jobs?.length || !paneId) return [];
  const links: PaneJobLink[] = [];
  for (const job of jobs) {
    const roles: PaneJobRole[] = [];
    if (jobTargetsPane(job, paneId)) roles.push("target");
    const triggerEvents = paneTriggerEvents(job.triggers, paneId);
    if (triggerEvents.length > 0) roles.push("trigger");
    if (roles.length === 0) continue;
    links.push({ job, roles, triggerEvents });
  }
  return links.sort((a, b) => {
    const diff = linkRank(a) - linkRank(b);
    if (diff !== 0) return diff;
    return a.job.name.localeCompare(b.job.name, locale);
  });
}

/** Describes how a linked job connects to this Pane. */
export function paneJobRoleLabel(link: PaneJobLink): string {
  const parts: string[] = [];
  if (link.roles.includes("target")) parts.push(text("jobs.pane.role.target"));
  for (const event of link.triggerEvents) {
    switch (event) {
      case "finished":
        parts.push(text("jobs.pane.role.finished"));
        break;
      case "failed":
        parts.push(text("jobs.pane.role.failed"));
        break;
      case "approval":
        parts.push(text("jobs.pane.role.approval"));
        break;
      default:
        parts.push(text("jobs.pane.role.event", { event }));
        break;
    }
  }
  return parts.join(" · ");
}

/** Computes the visual tone, concise chip label and accessible tooltip for a Pane's linked jobs. */
export function paneJobsIndicator(links: readonly PaneJobLink[]): PaneJobsIndicator {
  const running = links.reduce((sum, link) => sum + (link.job.activeRuns ?? 0), 0);
  const enabledFailed = links.filter(
    (link) => link.job.enabled && link.job.lastRunState === "failed",
  ).length;
  const enabled = links.filter((link) => link.job.enabled).length;
  const tone: PaneJobsIndicator["tone"] =
    running > 0 ? "running" : enabledFailed > 0 ? "error" : enabled > 0 ? "active" : "muted";
  const single = links.length === 1 ? links[0] : undefined;
  const chipLabel = single ? single.job.name : text("jobs.pane.chip", { count: links.length });
  const statusParts: string[] = [];
  if (running > 0) statusParts.push(text("jobs.status.running", { count: running }));
  if (enabledFailed > 0) statusParts.push(text("jobs.status.failed", { count: enabledFailed }));
  if (single) {
    if (!single.job.enabled && running === 0) statusParts.push(text("jobs.state.disabled"));
    const detail = statusParts.length > 0 ? ` · ${statusParts.join(" · ")}` : "";
    return {
      tone,
      chipLabel,
      tooltip: text("jobs.pane.tooltipSingle", { name: single.job.name, detail }),
    };
  }
  if (enabled > 0)
    statusParts.push(text("jobs.status.enabledOf", { enabled, total: links.length }));
  else statusParts.push(text("jobs.status.disabled", { count: links.length }));
  return {
    tone,
    chipLabel,
    tooltip: text("jobs.pane.tooltip", {
      count: links.length,
      status: statusParts.join(" · "),
    }),
  };
}

export interface HostJobsStore {
  /** Jobs cached for a Daemon, or empty when none are loaded. */
  jobsForDaemon: (daemonId: string) => readonly HostJobSummary[];
  /** Jobs actively linked to `paneId` on `daemonId`. */
  linkedJobsForPane: (daemonId: string, paneId: string) => PaneJobLink[];
  /** Toggles a job's enabled state and updates the local cache. */
  setEnabled: (daemonId: string, jobId: string, enabled: boolean) => Promise<HostJobSummary | null>;
  /** Triggers a manual run for a job and refreshes the Daemon cache. */
  runNow: (daemonId: string, jobId: string) => Promise<void>;
  /** Refreshes the cached job list for a Daemon. */
  refreshDaemon: (daemonId: string) => Promise<void>;
  /** Replaces a single job in the local cache (e.g. after edits in `HostJobsDialog`). */
  patchJob: (daemonId: string, job: HostJobSummary) => void;
  /** Replaces a Daemon's cached job list (e.g. after `HostJobsDialog` refreshes). */
  replaceJobs: (daemonId: string, jobs: readonly HostJobSummary[]) => void;
  /** Removes a deleted job from the local cache. */
  removeJob: (daemonId: string, jobId: string) => void;
  /** Opens `HostJobsDialog`, optionally straight to a specific job detail. */
  openJobs: (jobId?: string | null) => void;
}

const emptyStore: HostJobsStore = {
  jobsForDaemon: () => [],
  linkedJobsForPane: () => [],
  setEnabled: async () => null,
  runNow: async () => {},
  refreshDaemon: async () => {},
  patchJob: () => {},
  replaceJobs: () => {},
  removeJob: () => {},
  openJobs: () => {},
};

const HostJobsContext = createContext<HostJobsStore>(emptyStore, "host-jobs");

export function useHostJobs(): HostJobsStore {
  return readContext(HostJobsContext);
}

/**
 * Caches each online Host's E2E-encrypted `hostJobs` list whenever its lightweight summary reports
 * at least one job, keeping Pane-linked automation indicators fresh without storing job definitions
 * on the Server.
 */
export function HostJobsProvider(props: {
  daemons: MaybeAccessor<Record<string, DaemonProjection>>;
  summaries: MaybeAccessor<Record<string, HostJobsSummary>>;
  enabled?: MaybeAccessor<boolean>;
  initialJobs?: Record<string, readonly HostJobSummary[]>;
  query?: typeof api.hostJobs;
  onOpenJobs: (jobId?: string | null) => void;
  children: Child;
}): Child {
  const queryJobs = props.query ?? api.hostJobs;
  const jobsByDaemon = signal<Record<string, readonly HostJobSummary[]>>(props.initialJobs ?? {});
  const versions = new Map<string, number>();
  const lastKeys = new Map<string, string>();
  let alive = true;
  onCleanup(() => {
    alive = false;
  });

  async function refreshDaemon(daemonId: string) {
    if (!daemonId) return;
    const version = (versions.get(daemonId) ?? 0) + 1;
    versions.set(daemonId, version);
    try {
      const response = await queryJobs(daemonId, { type: "list" });
      if (!alive || versions.get(daemonId) !== version) return;
      if (response.type !== "list") return;
      jobsByDaemon.update((prev) => ({ ...prev, [daemonId]: response.jobs ?? [] }));
    } catch {
      // Transient host RPC failures stay quiet on the Pane header; the full board reports errors.
    }
  }

  effect(() => {
    if (props.initialJobs) return;
    if (props.enabled !== undefined && !read(props.enabled)) {
      lastKeys.clear();
      return;
    }
    const daemons = read(props.daemons);
    const summaries = read(props.summaries);
    for (const daemonId of [...lastKeys.keys()]) {
      if (!(daemonId in summaries)) lastKeys.delete(daemonId);
    }
    for (const [daemonId, summary] of Object.entries(summaries)) {
      const daemon = daemons[daemonId];
      const online = Boolean(daemon && daemon.status === "online" && !daemon.sleeping);
      if (summary.total === 0) {
        lastKeys.delete(daemonId);
        if (untrack(() => (jobsByDaemon()[daemonId]?.length ?? 0) > 0)) {
          jobsByDaemon.update((prev) => {
            const { [daemonId]: _removed, ...rest } = prev;
            return rest;
          });
        }
        continue;
      }
      if (!online) {
        lastKeys.delete(daemonId);
        continue;
      }
      const key = `${summary.total}:${summary.enabled}:${summary.running}:${summary.failed}:${summary.invalid}`;
      if (lastKeys.get(daemonId) === key) continue;
      lastKeys.set(daemonId, key);
      void refreshDaemon(daemonId);
    }
  });

  function patchJob(daemonId: string, updated: HostJobSummary) {
    jobsByDaemon.update((prev) => {
      const existing = prev[daemonId];
      if (!existing) return prev;
      return {
        ...prev,
        [daemonId]: existing.map((item) => (item.id === updated.id ? updated : item)),
      };
    });
  }

  function replaceJobs(daemonId: string, jobs: readonly HostJobSummary[]) {
    jobsByDaemon.update((prev) => ({ ...prev, [daemonId]: jobs }));
  }

  function removeJob(daemonId: string, jobId: string) {
    jobsByDaemon.update((prev) => {
      const existing = prev[daemonId];
      if (!existing) return prev;
      return {
        ...prev,
        [daemonId]: existing.filter((item) => item.id !== jobId),
      };
    });
  }

  const store: HostJobsStore = {
    jobsForDaemon: (daemonId) => jobsByDaemon()[daemonId] ?? [],
    linkedJobsForPane: (daemonId, paneId) => linkedJobsForPane(jobsByDaemon()[daemonId], paneId),
    async setEnabled(daemonId, jobId, enabled) {
      const response = await queryJobs(daemonId, { type: "setEnabled", jobId, enabled });
      if (response.type === "setEnabled") {
        patchJob(daemonId, response.job);
        return response.job;
      }
      return null;
    },
    async runNow(daemonId, jobId) {
      await queryJobs(daemonId, { type: "run", jobId, skipGate: false });
      await refreshDaemon(daemonId);
    },
    refreshDaemon,
    patchJob,
    replaceJobs,
    removeJob,
    openJobs: props.onOpenJobs,
  };

  return HostJobsContext.Provider({ value: store, children: props.children });
}
