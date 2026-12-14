import {
  type Child,
  computed,
  effect,
  For,
  type MaybeAccessor,
  onCleanup,
  read,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import { locale, localizedText, text } from "@/i18n/text";
import { Alert } from "@/ui/alert";
import { Button } from "@/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/ui/dialog";
import { Hint } from "@/ui/hint";
import { IconButton } from "@/ui/icon-button";
import {
  ArrowLeft,
  ArrowUpRight,
  Bot,
  Check,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CirclePause,
  Clock,
  Copy,
  LoaderCircle,
  MessageSquare,
  Play,
  RefreshCw,
  Terminal,
  Trash2,
  TriangleAlert,
} from "@/ui/icons";
import { Switch } from "@/ui/switch";
import { api, type HostInvalidJobFile, type HostJobDetail, type HostJobSummary } from "../api";
import { UnencryptedNote } from "../e2e/disclosure";
import type { LocalizedText } from "../generated/v3-http-api.schema";
import type { DaemonProjection, HostJobsSummary } from "../generated/v3-server-message.schema";
import { cn } from "../lib/utils";
import type { Projection } from "../model";
import { paneKindNames } from "../pane-kind";
import { messageOf } from "../workspace-shell/error-message";

export type HostJobsIndicator = {
  tone: "none" | "running" | "error";
  tooltip: string;
  statusLabel: string;
};

/** Computes the sidebar button's quiet indicator dot and accessible tooltip from a Host summary. */
export function hostJobsIndicator(
  summary: HostJobsSummary | undefined,
  online: boolean,
): HostJobsIndicator {
  if (!summary) {
    return { tone: "none", tooltip: text("jobs.title"), statusLabel: "" };
  }
  const running = online ? summary.running : 0;
  const hasError = summary.failed > 0 || summary.invalid > 0;
  const tone: HostJobsIndicator["tone"] = hasError ? "error" : running > 0 ? "running" : "none";
  const parts: string[] = [];
  if (running > 0) parts.push(text("jobs.status.running", { count: running }));
  if (summary.failed > 0) parts.push(text("jobs.status.failed", { count: summary.failed }));
  if (summary.invalid > 0) parts.push(text("jobs.status.invalidFiles", { count: summary.invalid }));
  if (summary.enabled > 0) parts.push(text("jobs.status.enabled", { count: summary.enabled }));
  else if (summary.total > 0) parts.push(text("jobs.status.disabled", { count: summary.total }));
  else if (parts.length === 0) parts.push(text("jobs.status.none"));
  const statusLabel = parts.join(" · ");
  return {
    tone,
    tooltip: text("jobs.indicatorTooltip", { status: statusLabel }),
    statusLabel,
  };
}

const timeFormat = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" });
const monthDayTimeFormat = new Intl.DateTimeFormat(locale, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
const fullDateTimeFormat = new Intl.DateTimeFormat(locale, {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

/** Formats a local/RFC3339 timestamp compactly relative to today. */
export function formatJobTimestamp(raw: string | null | undefined, now = new Date()): string {
  if (!raw) return "";
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  const dayStart = (value: Date) =>
    new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const diffDays = Math.round((dayStart(date) - dayStart(now)) / 86_400_000);
  if (diffDays === 0) return text("jobs.time.today", { time: timeFormat.format(date) });
  if (diffDays === 1) return text("jobs.time.tomorrow", { time: timeFormat.format(date) });
  if (diffDays === -1) return text("jobs.time.yesterday", { time: timeFormat.format(date) });
  if (date.getFullYear() === now.getFullYear()) return monthDayTimeFormat.format(date);
  return fullDateTimeFormat.format(date);
}

/** Formats run duration from start/end ISO timestamps. */
export function formatRunDuration(
  startedAt: string,
  finishedAt: string | null | undefined,
): string | null {
  if (!finishedAt) return null;
  const start = Date.parse(startedAt);
  const end = Date.parse(finishedAt);
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return null;
  const ms = end - start;
  if (ms < 1000) return text("jobs.duration.underSecond");
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return text("jobs.duration.seconds", { seconds: totalSeconds });
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60)
    return seconds > 0
      ? text("jobs.duration.minutesSeconds", { minutes, seconds })
      : text("jobs.duration.minutes", { minutes });
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes > 0
    ? text("jobs.duration.hoursMinutes", { hours, minutes: remMinutes })
    : text("jobs.duration.hours", { hours });
}

function formatEveryDuration(raw: string): string {
  const match = /^(\d+)(ms|s|m|h|d)$/.exec(raw.trim());
  if (!match) return raw;
  const [, value, unit] = match;
  switch (unit) {
    case "s":
      return text("jobs.every.seconds", { count: Number(value) });
    case "m":
      return text("jobs.every.minutes", { count: Number(value) });
    case "h":
      return text("jobs.every.hours", { count: Number(value) });
    case "d":
      return text("jobs.every.days", { count: Number(value) });
    default:
      return raw;
  }
}

/** Translates Daemon trigger summary strings into concise Korean labels. */
export function formatTriggerLabel(raw: string, now = new Date()): string {
  if (raw.startsWith("every:")) {
    return text("jobs.trigger.every", {
      interval: formatEveryDuration(raw.slice("every:".length).trim()),
    });
  }
  if (raw.startsWith("cron:")) {
    return `cron ${raw.slice("cron:".length).trim()}`;
  }
  if (raw.startsWith("once:")) {
    const at = raw.slice("once:".length).trim();
    return text("jobs.trigger.once", { time: formatJobTimestamp(at, now) });
  }
  if (raw.startsWith("file:")) {
    return text("jobs.trigger.file", { path: raw.slice("file:".length).trim() });
  }
  if (raw.startsWith("pane:")) {
    return text("jobs.trigger.pane", { pane: raw.slice("pane:".length).trim() });
  }
  if (raw.startsWith("job:")) {
    return text("jobs.trigger.job", { job: raw.slice("job:".length).trim() });
  }
  if (raw.startsWith("webhook")) {
    return raw.replace("webhook", "Webhook");
  }
  if (raw === "manual") return text("jobs.trigger.manual");
  return raw;
}

/** Translates Daemon target summary strings into concise Korean labels. */
export function formatTargetLabel(target: string): string {
  if (target.startsWith("open:")) {
    const agent = target.slice("open:".length).trim();
    return agent ? `${paneKindNames.agent} · ${agent}` : paneKindNames.agent;
  }
  if (target.startsWith("pane:")) return text("jobs.target.pane");
  if (target === "command") return text("jobs.target.command");
  return target;
}

export function runStateMeta(state: string | null | undefined): {
  label: string;
  tone: "running" | "success" | "muted" | "error";
} {
  switch (state) {
    case "running":
      return { label: text("jobs.run.running"), tone: "running" };
    case "queued":
      return { label: text("jobs.run.queued"), tone: "running" };
    case "waiting_pane":
      return { label: text("jobs.run.waitingPane"), tone: "running" };
    case "completed":
      return { label: text("jobs.run.completed"), tone: "success" };
    case "skipped":
      return { label: text("jobs.run.skipped"), tone: "muted" };
    case "failed":
      return { label: text("jobs.run.failed"), tone: "error" };
    case "timed_out":
      return { label: text("jobs.run.timedOut"), tone: "error" };
    default:
      return { label: state || text("jobs.run.none"), tone: "muted" };
  }
}

/** A run's error or summary: in this page's language when it is one of the Host's sentences, else
 * as the Host wrote it (a command's output, anyone else's words, or a run kept before the Host
 * recorded its sentence). */
export function runText(
  words: string | null | undefined,
  sentence: LocalizedText | null | undefined,
): string | undefined {
  return sentence ? localizedText(sentence) : words || undefined;
}

function triggerKindLabel(kind: string): string {
  switch (kind) {
    case "schedule":
      return text("jobs.triggerKind.schedule");
    case "once":
      return text("jobs.triggerKind.once");
    case "file":
      return text("jobs.triggerKind.file");
    case "pane":
      return text("jobs.triggerKind.pane");
    case "job":
      return text("jobs.triggerKind.job");
    case "webhook":
      return "Webhook";
    case "manual":
      return text("jobs.triggerKind.manual");
    default:
      return kind;
  }
}

function gateWhenLabel(when: string): string {
  switch (when) {
    case "exit0":
      return text("jobs.gate.exit0");
    case "output":
      return text("jobs.gate.output");
    case "changed":
      return text("jobs.gate.changed");
    case "new":
      return text("jobs.gate.new");
    default:
      return when;
  }
}

function overlapLabel(overlap: string): string {
  switch (overlap) {
    case "skip":
      return text("jobs.overlap.skip");
    case "queue":
      return text("jobs.overlap.queue");
    case "parallel":
      return text("jobs.overlap.parallel");
    default:
      return overlap;
  }
}

function findLivePane(
  projection: Projection,
  paneId: string | null | undefined,
): { workspaceId: string; tabId: string; paneId: string } | null {
  if (!paneId) return null;
  for (const tab of Object.values(projection.tabs)) {
    if (tab.panes[paneId]) {
      return { workspaceId: tab.workspaceId, tabId: tab.id, paneId };
    }
  }
  return null;
}

function sortJobs(items: readonly HostJobSummary[]): HostJobSummary[] {
  const rank = (job: HostJobSummary) => {
    if ((job.activeRuns ?? 0) > 0) return 0;
    if (job.lastRunState === "failed" && job.enabled) return 1;
    if (job.enabled) return 2;
    if (job.lastRunState === "failed") return 3;
    return 4;
  };
  return [...items].sort((a, b) => {
    const diff = rank(a) - rank(b);
    if (diff !== 0) return diff;
    return a.name.localeCompare(b.name, locale);
  });
}

function TargetIcon(props: { target: string }): Child {
  if (props.target.startsWith("open:")) return <Bot class="size-3.5 shrink-0" />;
  if (props.target.startsWith("pane:")) return <MessageSquare class="size-3.5 shrink-0" />;
  return <Terminal class="size-3.5 shrink-0" />;
}

export function JobStatusIcon(props: { job: HostJobSummary }): Child {
  if ((props.job.activeRuns ?? 0) > 0) {
    return <LoaderCircle class="size-4 shrink-0 animate-spin text-primary" aria-hidden="true" />;
  }
  if (props.job.lastRunState === "failed") {
    return <CircleAlert class="size-4 shrink-0 text-destructive" aria-hidden="true" />;
  }
  if (props.job.enabled) {
    return <CircleCheck class="size-4 shrink-0 text-success" aria-hidden="true" />;
  }
  return <CirclePause class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />;
}

function RunStateIcon(props: { state: string }): Child {
  const meta = runStateMeta(props.state);
  if (meta.tone === "running") {
    return <LoaderCircle class="size-3.5 shrink-0 animate-spin text-primary" aria-hidden="true" />;
  }
  if (meta.tone === "error") {
    return <CircleAlert class="size-3.5 shrink-0 text-destructive" aria-hidden="true" />;
  }
  if (meta.tone === "success") {
    return <CircleCheck class="size-3.5 shrink-0 text-success" aria-hidden="true" />;
  }
  return <CirclePause class="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
}

/**
 * Status board dialog for a Host's `stoa job` definitions and recent executions, with
 * enable/disable, run-now, delete, and jump-to-Pane actions.
 */
export function HostJobsDialog(props: {
  open: MaybeAccessor<boolean>;
  onOpenChange: (open: boolean) => void;
  daemon: MaybeAccessor<DaemonProjection | null>;
  summary: MaybeAccessor<HostJobsSummary | undefined>;
  projection: MaybeAccessor<Projection>;
  onNavigatePane: (workspaceId: string, target: { tabId: string; paneId: string }) => void;
  initialJobId?: MaybeAccessor<string | null | undefined>;
  onJobsLoaded?: (daemonId: string, jobs: HostJobSummary[]) => void;
  onJobUpdated?: (daemonId: string, job: HostJobSummary) => void;
  onJobDeleted?: (daemonId: string, jobId: string) => void;
  query?: typeof api.hostJobs;
}): Child {
  const queryJobs = props.query ?? api.hostJobs;
  const jobs = signal<HostJobSummary[]>([]);
  const invalidFiles = signal<HostInvalidJobFile[]>([]);
  const jobsDir = signal<string>("");
  const loading = signal(false);
  const error = signal<string | null>(null);
  const selectedJobId = signal<string | null>(null);
  const detail = signal<HostJobDetail | null>(null);
  const detailLoading = signal(false);
  const detailError = signal<string | null>(null);
  const busyAction = signal<{ jobId: string; kind: "toggle" | "run" | "delete" } | null>(null);
  const deletingJob = signal<HostJobSummary | null>(null);
  const deleteDialogOpen = signal(false);
  const deleting = signal(false);
  const actionMessage = signal<string | null>(null);
  const copiedPath = signal(false);

  const busyJobId = () => busyAction()?.jobId ?? null;
  const isRunningNow = (jobId: string) => {
    const busy = busyAction();
    return busy?.jobId === jobId && busy.kind === "run";
  };

  let listGeneration = 0;
  let detailGeneration = 0;
  let listInFlight = false;
  let listRefreshQueued = false;
  let detailInFlight = false;
  let detailRefreshQueuedId: string | null = null;
  let copyTimer: number | undefined;
  let actionMessageTimer: number | undefined;

  function showActionMessage(message: string) {
    actionMessage.set(message);
    window.clearTimeout(actionMessageTimer);
    actionMessageTimer = window.setTimeout(() => actionMessage.set(null), 4_000);
  }

  const daemon = () => read(props.daemon);
  const hostName = computed(() => daemon()?.name ?? "Host");
  const online = computed(() => {
    const current = daemon();
    return Boolean(current && current.status === "online" && !current.sleeping);
  });
  const sortedJobs = computed(() => sortJobs(jobs()));
  const hasActiveRun = computed(
    () =>
      (read(props.summary)?.running ?? 0) > 0 || jobs().some((job) => (job.activeRuns ?? 0) > 0),
  );
  const headerCounts = computed(() => {
    const items = jobs();
    const enabled = items.filter((job) => job.enabled).length;
    const running = items.reduce((sum, job) => sum + (job.activeRuns ?? 0), 0);
    const failed = items.filter((job) => job.lastRunState === "failed").length;
    const parts: string[] = [];
    if (running > 0) parts.push(text("jobs.status.running", { count: running }));
    if (failed > 0) parts.push(text("jobs.status.failed", { count: failed }));
    parts.push(text("jobs.status.enabledOf", { enabled, total: items.length }));
    return parts.join(" · ");
  });

  async function refreshList(silent = false) {
    const current = untrack(daemon);
    if (!current || !untrack(online)) return;
    if (silent && listInFlight) {
      listRefreshQueued = true;
      return;
    }
    const gen = ++listGeneration;
    listInFlight = true;
    listRefreshQueued = false;
    if (!silent) {
      loading.set(true);
      error.set(null);
    }
    try {
      const response = await queryJobs(current.id, { type: "list" });
      if (gen !== listGeneration) return;
      if (response.type !== "list") {
        throw new Error(text("jobs.errors.unexpectedList"));
      }
      jobsDir.set(response.jobsDir);
      const loaded = response.jobs ?? [];
      jobs.set(loaded);
      props.onJobsLoaded?.(current.id, loaded);
      invalidFiles.set(response.invalid ?? []);
      error.set(null);
    } catch (reason) {
      if (gen !== listGeneration) return;
      error.set(messageOf(reason));
    } finally {
      if (gen === listGeneration) {
        listInFlight = false;
        if (!silent) loading.set(false);
        if (listRefreshQueued && untrack(() => read(props.open))) {
          listRefreshQueued = false;
          void refreshList(true);
        }
      }
    }
  }

  async function loadDetail(jobId: string, silent = false) {
    const current = untrack(daemon);
    if (!current || !untrack(online)) return;
    if (silent && detailInFlight) {
      detailRefreshQueuedId = jobId;
      return;
    }
    const gen = ++detailGeneration;
    detailInFlight = true;
    detailRefreshQueuedId = null;
    if (!silent) {
      detailLoading.set(true);
      detailError.set(null);
    }
    try {
      const response = await queryJobs(current.id, { type: "show", jobId });
      if (gen !== detailGeneration) return;
      if (response.type !== "show") {
        throw new Error(text("jobs.errors.unexpectedDetail"));
      }
      detail.set(response.detail);
      detailError.set(null);
    } catch (reason) {
      if (gen !== detailGeneration) return;
      detailError.set(messageOf(reason));
    } finally {
      if (gen === detailGeneration) {
        detailInFlight = false;
        if (!silent) detailLoading.set(false);
        const queuedId = detailRefreshQueuedId;
        if (queuedId && untrack(() => read(props.open) && selectedJobId() === queuedId)) {
          detailRefreshQueuedId = null;
          void loadDetail(queuedId, true);
        }
      }
    }
  }

  function openDetail(jobId: string) {
    selectedJobId.set(jobId);
    detail.set(null);
    detailError.set(null);
    actionMessage.set(null);
    void loadDetail(jobId);
  }

  function backToList() {
    detailGeneration += 1;
    selectedJobId.set(null);
    detail.set(null);
    detailError.set(null);
    actionMessage.set(null);
  }

  async function toggleEnabled(jobId: string, enabled: boolean) {
    const current = untrack(daemon);
    if (!current || !untrack(online) || untrack(busyJobId)) return;
    busyAction.set({ jobId, kind: "toggle" });
    error.set(null);
    detailError.set(null);
    actionMessage.set(null);
    try {
      const response = await queryJobs(current.id, { type: "setEnabled", jobId, enabled });
      if (response.type === "setEnabled") {
        jobs.update((items) => items.map((item) => (item.id === jobId ? response.job : item)));
        props.onJobUpdated?.(current.id, response.job);
        if (untrack(selectedJobId) === jobId) {
          detail.update((existing) => (existing ? { ...existing, job: response.job } : existing));
        }
      }
    } catch (reason) {
      const msg = messageOf(reason);
      if (untrack(selectedJobId) === jobId) detailError.set(msg);
      else error.set(msg);
    } finally {
      busyAction.set(null);
    }
  }

  async function runNow(jobId: string) {
    const current = untrack(daemon);
    if (!current || !untrack(online) || untrack(busyJobId)) return;
    busyAction.set({ jobId, kind: "run" });
    error.set(null);
    detailError.set(null);
    actionMessage.set(null);
    try {
      const response = await queryJobs(current.id, { type: "run", jobId, skipGate: false });
      if (response.type === "run") {
        if (response.run.state === "queued" || response.run.state === "running") {
          showActionMessage(text("jobs.messages.runStarted", { run: response.run.runNumber }));
        } else {
          const meta = runStateMeta(response.run.state);
          const summary = runText(response.run.summary, response.run.summaryLocalized);
          const note = summary ? `${meta.label} · ${summary}` : meta.label;
          showActionMessage(
            text("jobs.messages.runFinished", { run: response.run.runNumber, note }),
          );
        }
      }
      await refreshList(true);
      if (untrack(selectedJobId) === jobId) {
        await loadDetail(jobId, true);
      }
    } catch (reason) {
      const msg = messageOf(reason);
      if (untrack(selectedJobId) === jobId) detailError.set(msg);
      else error.set(msg);
    } finally {
      busyAction.set(null);
    }
  }

  function requestDelete(job: HostJobSummary) {
    if (!untrack(online) || untrack(busyJobId)) return;
    error.set(null);
    detailError.set(null);
    deletingJob.set(job);
    deleteDialogOpen.set(true);
  }

  async function confirmDelete() {
    const current = untrack(daemon);
    const target = untrack(deletingJob);
    if (
      !current ||
      !target ||
      !untrack(deleteDialogOpen) ||
      !untrack(online) ||
      untrack(busyJobId)
    ) {
      return;
    }
    busyAction.set({ jobId: target.id, kind: "delete" });
    deleting.set(true);
    error.set(null);
    detailError.set(null);
    actionMessage.set(null);
    try {
      const response = await queryJobs(current.id, { type: "delete", jobId: target.id });
      if (response.type !== "delete") {
        throw new Error(text("jobs.errors.unexpectedDelete"));
      }
      listGeneration += 1;
      listInFlight = false;
      listRefreshQueued = false;
      loading.set(false);
      jobs.update((items) => items.filter((item) => item.id !== target.id));
      props.onJobDeleted?.(current.id, target.id);
      deleteDialogOpen.set(false);
      if (untrack(selectedJobId) === target.id) {
        backToList();
      }
      showActionMessage(text("jobs.messages.deleted", { name: target.name }));
    } catch (reason) {
      deleteDialogOpen.set(false);
      const msg = messageOf(reason);
      if (untrack(selectedJobId) === target.id) detailError.set(msg);
      else error.set(msg);
    } finally {
      deleting.set(false);
      busyAction.set(null);
    }
  }

  function navigateToPane(paneId: string | null | undefined) {
    const target = findLivePane(read(props.projection), paneId);
    if (!target) return;
    props.onOpenChange(false);
    props.onNavigatePane(target.workspaceId, { tabId: target.tabId, paneId: target.paneId });
  }

  function copyPath(path: string) {
    void navigator.clipboard?.writeText(path).then(() => {
      copiedPath.set(true);
      window.clearTimeout(copyTimer);
      copyTimer = window.setTimeout(() => copiedPath.set(false), 2000);
    });
  }

  // Load when dialog opens or active Host changes while open.
  effect(() => {
    const isOpen = read(props.open);
    const daemonId = daemon()?.id ?? null;
    const isOnline = online();
    if (!isOpen) {
      untrack(() => {
        listGeneration += 1;
        detailGeneration += 1;
        listInFlight = false;
        listRefreshQueued = false;
        detailInFlight = false;
        detailRefreshQueuedId = null;
        selectedJobId.set(null);
        detail.set(null);
        detailError.set(null);
        deleteDialogOpen.set(false);
        actionMessage.set(null);
      });
      return;
    }
    if (!daemonId || !isOnline) return;
    const initialId = read(props.initialJobId) ?? null;
    untrack(() => {
      selectedJobId.set(initialId);
      detail.set(null);
      detailError.set(null);
      deleteDialogOpen.set(false);
      actionMessage.set(null);
      void refreshList(Boolean(initialId));
      if (initialId) void loadDetail(initialId, false);
    });
  });

  // Reactively refresh when Daemon pushes a new summary while the dialog is open.
  effect(() => {
    const isOpen = read(props.open);
    const currentSummary = read(props.summary);
    if (!isOpen || !currentSummary || !untrack(online)) return;
    // Read all fields so reactive tracking catches any count transition.
    void currentSummary.total;
    void currentSummary.enabled;
    void currentSummary.running;
    void currentSummary.failed;
    void currentSummary.invalid;
    untrack(() => {
      if (
        jobs().length > 0 ||
        invalidFiles().length > 0 ||
        currentSummary.total > 0 ||
        currentSummary.invalid > 0
      ) {
        void refreshList(true);
        const activeId = selectedJobId();
        if (activeId && !(deleting() && deletingJob()?.id === activeId)) {
          void loadDetail(activeId, true);
        }
      }
    });
  });

  // Gently poll only while a run is actively executing and the dialog stays open.
  effect(() => {
    if (!read(props.open) || !online() || !hasActiveRun()) return;
    const timer = window.setInterval(() => {
      void refreshList(true);
      const activeId = untrack(selectedJobId);
      if (activeId && !(untrack(deleting) && untrack(deletingJob)?.id === activeId)) {
        void loadDetail(activeId, true);
      }
    }, 3_000);
    onCleanup(() => window.clearInterval(timer));
  });

  onCleanup(() => {
    window.clearTimeout(copyTimer);
    window.clearTimeout(actionMessageTimer);
  });

  const liveDetailPaneId = computed(() => {
    const current = detail();
    if (!current) return null;
    const proj = read(props.projection);
    if (findLivePane(proj, current.job.paneId)) return current.job.paneId ?? null;
    for (const run of current.recentRuns ?? []) {
      if (findLivePane(proj, run.paneId)) return run.paneId ?? null;
    }
    return null;
  });

  return (
    <Dialog open={props.open} onOpenChange={(open) => props.onOpenChange(open)}>
      <DialogContent class="flex flex-col gap-4 sm:max-w-2xl">
        <Show
          when={() => selectedJobId() === null}
          fallback={
            <>
              <DialogHeader class="gap-2">
                <div class="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    touch="grow"
                    class="-ml-2"
                    onClick={backToList}
                  >
                    <ArrowLeft class="size-4" />
                    {text("jobs.detail.back")}
                  </Button>
                  <IconButton
                    label={text("jobs.detail.refresh")}
                    tooltip
                    disabled={() => !online() || detailLoading()}
                    onClick={() => {
                      const id = untrack(selectedJobId);
                      if (id) void loadDetail(id, false);
                    }}
                  >
                    <RefreshCw class={() => cn(detailLoading() && "animate-spin")} />
                  </IconButton>
                </div>
                <DialogTitle class="truncate">
                  {() =>
                    detail()?.job.name ??
                    jobs().find((j) => j.id === selectedJobId())?.name ??
                    text("jobs.detail.title")
                  }
                </DialogTitle>
                <Show when={() => Boolean(detail())}>
                  <DialogDescription class="flex flex-wrap items-center gap-2 text-caption">
                    {() => {
                      const current = detail();
                      if (!current) return null;
                      const job = current.job;
                      return (
                        <>
                          <span class="inline-flex items-center gap-1">
                            <TargetIcon target={job.target} />
                            {formatTargetLabel(job.target)}
                          </span>
                          <Show when={() => Boolean(job.nextRunAt && job.enabled)}>
                            <span class="tabular-nums">
                              ·{" "}
                              {text("jobs.detail.nextRun", {
                                time: formatJobTimestamp(job.nextRunAt),
                              })}
                            </span>
                          </Show>
                        </>
                      );
                    }}
                  </DialogDescription>
                </Show>
              </DialogHeader>

              <Show when={() => !online()}>
                <p class="rounded-xl bg-muted p-3 text-caption text-muted-foreground">
                  {text("jobs.detail.offline")}
                </p>
              </Show>

              <Show when={detailError}>
                <Alert
                  action={
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        const id = untrack(selectedJobId);
                        if (id) void loadDetail(id, false);
                      }}
                    >
                      {text("jobs.actions.retry")}
                    </Button>
                  }
                >
                  {() => detailError() ?? ""}
                </Alert>
              </Show>

              <Show when={actionMessage}>
                <p class="rounded-xl bg-muted px-3 py-2 text-caption text-foreground">
                  {() => actionMessage() ?? ""}
                </p>
              </Show>

              <div class="-mx-1 flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-x-hidden overflow-y-auto px-1 py-1">
                <Show
                  when={() => !detailLoading() || Boolean(detail())}
                  fallback={
                    <div class="flex items-center justify-center gap-2 py-8 text-meta text-muted-foreground">
                      <LoaderCircle class="size-4 animate-spin" />
                      {text("jobs.detail.loading")}
                    </div>
                  }
                >
                  {() => {
                    const current = detail();
                    if (!current) return null;
                    const job = current.job;
                    const isBusy = () => busyJobId() === job.id;
                    return (
                      <>
                        {/* Emergency operational controls + Pane jump */}
                        <div class="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl bg-surface p-3 shadow-layer-pane">
                          <div class="flex min-w-0 items-center gap-2">
                            <JobStatusIcon job={job} />
                            <span class="text-control font-medium">
                              {(job.activeRuns ?? 0) > 0
                                ? text("jobs.state.runningCount", { count: job.activeRuns })
                                : job.enabled
                                  ? text("jobs.state.enabled")
                                  : text("jobs.state.disabled")}
                            </span>
                            <Switch
                              aria-label={text("jobs.actions.enableNamed", { name: job.name })}
                              checked={() => detail()?.job.enabled ?? job.enabled}
                              disabled={() => !online() || isBusy()}
                              onCheckedChange={(next) => void toggleEnabled(job.id, next)}
                            />
                          </div>
                          <div class="flex flex-wrap items-center gap-2">
                            <Show when={() => Boolean(liveDetailPaneId())}>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                touch="grow"
                                onClick={() => navigateToPane(untrack(liveDetailPaneId))}
                              >
                                <ArrowUpRight class="size-4" />
                                {text("jobs.detail.goToPane")}
                              </Button>
                            </Show>
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              touch="grow"
                              disabled={() => !online() || isBusy()}
                              onClick={() => void runNow(job.id)}
                            >
                              {() =>
                                isRunningNow(job.id) ? (
                                  <LoaderCircle class="size-4 animate-spin" />
                                ) : (
                                  <Play class="size-4" />
                                )
                              }
                              {text("jobs.actions.runNow")}
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              touch="grow"
                              disabled={() => !online() || isBusy()}
                              onClick={() => requestDelete(job)}
                            >
                              <Trash2 class="size-4" />
                              {text("jobs.actions.delete")}
                            </Button>
                          </div>
                        </div>

                        {/* Definition summary (read-only; secrets remain CLI-only) */}
                        <section class="grid min-w-0 gap-2">
                          <h3 class="text-meta font-semibold text-muted-foreground">
                            {text("jobs.detail.definition")}
                          </h3>
                          <dl class="grid min-w-0 gap-2 rounded-xl bg-muted p-3 text-caption">
                            <div class="grid min-w-0 gap-1 sm:grid-cols-[96px_minmax(0,1fr)]">
                              <dt class="font-medium text-muted-foreground">
                                {text("jobs.detail.triggers")}
                              </dt>
                              <dd class="flex min-w-0 flex-wrap gap-1 text-foreground">
                                {(job.triggers ?? []).map((trigger) => (
                                  <span class="rounded-md bg-surface px-2 py-1 shadow-layer-control">
                                    {formatTriggerLabel(trigger)}
                                  </span>
                                ))}
                              </dd>
                            </div>
                            <Show when={() => Boolean(current.gate)}>
                              <div class="grid min-w-0 gap-1 sm:grid-cols-[96px_minmax(0,1fr)]">
                                <dt class="font-medium text-muted-foreground">Gate</dt>
                                <dd class="grid min-w-0 gap-1 text-foreground">
                                  <code class="font-mono text-code break-all">
                                    {current.gate?.command}
                                  </code>
                                  <span class="text-muted-foreground">
                                    {text("jobs.detail.gateCondition", {
                                      condition: gateWhenLabel(current.gate?.when ?? ""),
                                    })}
                                    {current.gate?.timeout
                                      ? ` · ${text("jobs.detail.gateTimeout", { timeout: current.gate.timeout })}`
                                      : ""}
                                    {current.gateState?.lastOutcome
                                      ? ` · ${text("jobs.detail.gateLastOutcome", { outcome: current.gateState.lastOutcome })}`
                                      : ""}
                                    {current.gateState?.lastCheckedAt
                                      ? ` (${formatJobTimestamp(current.gateState.lastCheckedAt)})`
                                      : ""}
                                  </span>
                                </dd>
                              </div>
                            </Show>
                            <Show when={() => Boolean(current.command)}>
                              <div class="grid min-w-0 gap-1 sm:grid-cols-[96px_minmax(0,1fr)]">
                                <dt class="font-medium text-muted-foreground">
                                  {text("jobs.detail.command")}
                                </dt>
                                <dd class="min-w-0">
                                  <code class="font-mono text-code break-all text-foreground">
                                    {current.command}
                                  </code>
                                </dd>
                              </div>
                            </Show>
                            <Show when={() => Boolean(job.cwd || job.workspace)}>
                              <div class="grid min-w-0 gap-1 sm:grid-cols-[96px_minmax(0,1fr)]">
                                <dt class="font-medium text-muted-foreground">
                                  {text("jobs.detail.location")}
                                </dt>
                                <dd class="grid min-w-0 gap-1 text-foreground">
                                  <Show when={() => Boolean(job.cwd)}>
                                    <code class="font-mono text-code break-all">{job.cwd}</code>
                                  </Show>
                                  <Show when={() => Boolean(job.workspace)}>
                                    <span class="text-muted-foreground">
                                      {text("jobs.detail.workspace", { workspace: job.workspace })}
                                    </span>
                                  </Show>
                                </dd>
                              </div>
                            </Show>
                            <Show
                              when={() =>
                                Boolean(
                                  current.agent ||
                                    current.model ||
                                    current.mode ||
                                    current.effort ||
                                    current.isolation,
                                )
                              }
                            >
                              <div class="grid min-w-0 gap-1 sm:grid-cols-[96px_minmax(0,1fr)]">
                                <dt class="font-medium text-muted-foreground">
                                  {text("jobs.detail.options")}
                                </dt>
                                <dd class="min-w-0 break-words text-foreground">
                                  {[
                                    current.agent ? `agent ${current.agent}` : null,
                                    current.model ? `model ${current.model}` : null,
                                    current.mode ? `mode ${current.mode}` : null,
                                    current.effort ? `effort ${current.effort}` : null,
                                    current.isolation
                                      ? text("jobs.detail.isolation", {
                                          isolation: current.isolation,
                                        })
                                      : null,
                                  ]
                                    .filter(Boolean)
                                    .join(" · ")}
                                </dd>
                              </div>
                            </Show>
                            <div class="grid min-w-0 gap-1 sm:grid-cols-[96px_minmax(0,1fr)]">
                              <dt class="font-medium text-muted-foreground">
                                {text("jobs.detail.policy")}
                              </dt>
                              <dd class="min-w-0 tabular-nums text-foreground">
                                {[
                                  overlapLabel(current.overlap),
                                  current.dailyLimit
                                    ? text("jobs.detail.dailyLimit", { count: current.dailyLimit })
                                    : null,
                                  current.maxRuns
                                    ? text("jobs.detail.maxRuns", { count: current.maxRuns })
                                    : null,
                                  current.expiresAt
                                    ? text("jobs.detail.expires", {
                                        time: formatJobTimestamp(current.expiresAt),
                                      })
                                    : null,
                                  text("jobs.detail.totalRuns", { count: job.totalRuns ?? 0 }),
                                ]
                                  .filter(Boolean)
                                  .join(" · ")}
                              </dd>
                            </div>
                            <Show when={() => Boolean(current.webhookAuth)}>
                              <div class="grid min-w-0 gap-1 sm:grid-cols-[96px_minmax(0,1fr)]">
                                <dt class="font-medium text-muted-foreground">Webhook</dt>
                                <dd class="min-w-0 text-foreground">
                                  {current.webhookAuth} ·{" "}
                                  {text("jobs.detail.webhookSecrets").split("{{command}}")[0]}
                                  <code class="font-mono text-code">stoa job hook</code>
                                  {text("jobs.detail.webhookSecrets").split("{{command}}")[1]}
                                  <UnencryptedNote>
                                    {text("jobs.detail.webhookUnencrypted")}
                                  </UnencryptedNote>
                                </dd>
                              </div>
                            </Show>
                            <div class="grid min-w-0 gap-1 sm:grid-cols-[96px_minmax(0,1fr)]">
                              <dt class="font-medium text-muted-foreground">
                                {text("jobs.detail.definitionFile")}
                              </dt>
                              <dd class="flex min-w-0 items-center gap-2">
                                <Hint text={job.path}>
                                  {(trigger) => (
                                    <code
                                      {...trigger}
                                      class="min-w-0 flex-1 truncate font-mono text-code text-foreground"
                                    >
                                      {job.path}
                                    </code>
                                  )}
                                </Hint>
                                <IconButton
                                  label={
                                    copiedPath()
                                      ? text("jobs.detail.pathCopied")
                                      : text("jobs.detail.copyPath")
                                  }
                                  tooltip
                                  onClick={() => copyPath(job.path)}
                                >
                                  {() => (copiedPath() ? <Check class="text-success" /> : <Copy />)}
                                </IconButton>
                              </dd>
                            </div>
                          </dl>
                        </section>

                        <Show when={() => current.body.trim().length > 0}>
                          <section class="grid min-w-0 gap-2">
                            <h3 class="text-meta font-semibold text-muted-foreground">
                              {text("jobs.detail.prompt")}
                            </h3>
                            <pre class="max-h-40 min-w-0 overflow-auto rounded-xl bg-muted p-3 font-mono text-code whitespace-pre-wrap break-words text-foreground">
                              {current.body}
                            </pre>
                          </section>
                        </Show>

                        {/* Recent executions */}
                        <section class="grid min-w-0 gap-2">
                          <h3 class="text-meta font-semibold text-muted-foreground">
                            {text("jobs.detail.recentRuns")}
                          </h3>
                          <Show
                            when={() => (current.recentRuns ?? []).length > 0}
                            fallback={
                              <p class="rounded-xl bg-muted p-3 text-caption text-muted-foreground">
                                {text("jobs.detail.noRuns")}
                              </p>
                            }
                          >
                            <ul class="divide-y divide-border overflow-hidden rounded-xl bg-surface shadow-layer-pane">
                              <For each={() => current.recentRuns ?? []} keyBy={(run) => run.id}>
                                {(runAccessor) => {
                                  const run = runAccessor();
                                  const state = runStateMeta(run.state);
                                  const duration = formatRunDuration(run.startedAt, run.finishedAt);
                                  const summary = runText(run.summary, run.summaryLocalized);
                                  const error = runText(run.error, run.errorLocalized);
                                  const canJump = () =>
                                    Boolean(findLivePane(read(props.projection), run.paneId));
                                  return (
                                    <li class="grid gap-1 px-3 py-2">
                                      <div class="flex flex-wrap items-center gap-2">
                                        <RunStateIcon state={run.state} />
                                        <span
                                          class={cn(
                                            "text-caption font-medium",
                                            state.tone === "error" && "text-destructive",
                                            state.tone === "running" && "text-primary",
                                            state.tone === "muted" && "text-muted-foreground",
                                          )}
                                        >
                                          {state.label}
                                        </span>
                                        <span class="tabular-nums text-caption text-muted-foreground">
                                          #{run.runNumber} · {triggerKindLabel(run.triggerKind)}
                                          {run.triggerDetail ? ` (${run.triggerDetail})` : ""}
                                        </span>
                                        <span class="ml-auto tabular-nums text-caption text-muted-foreground">
                                          {formatJobTimestamp(run.startedAt)}
                                          {duration ? ` · ${duration}` : ""}
                                          {run.exitCode !== undefined && run.exitCode !== null
                                            ? ` · exit ${run.exitCode}`
                                            : ""}
                                        </span>
                                        <Show when={canJump}>
                                          <Button
                                            type="button"
                                            variant="ghost"
                                            size="sm"
                                            onClick={() => navigateToPane(run.paneId)}
                                          >
                                            <ArrowUpRight class="size-3.5" />
                                            {text("jobs.detail.runPane")}
                                          </Button>
                                        </Show>
                                      </div>
                                      <Show when={() => Boolean(summary)}>
                                        <p class="text-caption break-words text-muted-foreground">
                                          {summary}
                                        </p>
                                      </Show>
                                      <Show when={() => Boolean(error)}>
                                        <p class="text-caption break-words text-destructive">
                                          {error}
                                        </p>
                                      </Show>
                                    </li>
                                  );
                                }}
                              </For>
                            </ul>
                          </Show>
                        </section>
                      </>
                    );
                  }}
                </Show>
              </div>
            </>
          }
        >
          {/* List view */}
          <DialogHeader>
            <div class="flex items-center gap-2">
              <DialogTitle>{text("jobs.title")}</DialogTitle>
              <IconButton
                label={text("jobs.list.refresh")}
                tooltip
                disabled={() => !online() || loading()}
                onClick={() => void refreshList(false)}
              >
                <RefreshCw class={() => cn(loading() && "animate-spin")} />
              </IconButton>
            </div>
            <DialogDescription class="tabular-nums">
              {() =>
                online()
                  ? jobs().length > 0
                    ? `${hostName()} · ${headerCounts()}`
                    : text("jobs.list.description", { host: hostName() })
                  : text("jobs.list.offlineDescription", { host: hostName() })
              }
            </DialogDescription>
          </DialogHeader>

          <Show when={() => !online()}>
            <p class="rounded-xl bg-muted p-3 text-caption text-muted-foreground">
              {text("jobs.list.offline")}
            </p>
          </Show>

          <Show when={error}>
            <Alert
              action={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={() => !online() || loading()}
                  onClick={() => void refreshList(false)}
                >
                  {text("jobs.actions.retry")}
                </Button>
              }
            >
              {() => error() ?? ""}
            </Alert>
          </Show>

          <Show when={actionMessage}>
            <p class="rounded-xl bg-muted px-3 py-2 text-caption text-foreground">
              {() => actionMessage() ?? ""}
            </p>
          </Show>

          <div class="-mx-1 flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-x-hidden overflow-y-auto px-1 py-1">
            <Show when={() => invalidFiles().length > 0}>
              <section
                aria-label={text("jobs.invalid.label")}
                class="grid gap-2 rounded-xl bg-warning-surface p-3"
              >
                <div class="flex items-center gap-2 text-control font-medium text-warning">
                  <TriangleAlert class="size-4 shrink-0" aria-hidden="true" />
                  <span>{() => text("jobs.invalid.count", { count: invalidFiles().length })}</span>
                </div>
                <ul class="grid gap-1 text-caption">
                  <For each={invalidFiles} keyBy={(item) => item.path}>
                    {(item) => (
                      <li class="grid gap-0">
                        <code class="break-all font-mono text-code text-foreground">
                          {() => item().path}
                        </code>
                        <span class="break-words text-muted-foreground">{() => item().error}</span>
                      </li>
                    )}
                  </For>
                </ul>
              </section>
            </Show>

            <Show
              when={() => !loading() || jobs().length > 0}
              fallback={
                <div class="flex items-center justify-center gap-2 py-8 text-meta text-muted-foreground">
                  <LoaderCircle class="size-4 animate-spin" />
                  {text("jobs.list.loading")}
                </div>
              }
            >
              <Show
                when={() => sortedJobs().length > 0}
                fallback={
                  <Show when={() => online() && !error()}>
                    <div class="grid justify-items-center gap-2 rounded-xl bg-muted p-6 text-center">
                      <Clock class="size-6 text-muted-foreground" aria-hidden="true" />
                      <p class="text-control font-medium text-foreground">
                        {text("jobs.list.empty")}
                      </p>
                      <p class="max-w-copy text-caption text-muted-foreground">
                        {text("jobs.list.emptyHint").split("{{command}}")[0]}
                        <code class="font-mono text-code">stoa job</code>
                        {text("jobs.list.emptyHint").split("{{command}}")[1]}
                      </p>
                      <Show when={() => Boolean(jobsDir())}>
                        <code class="max-w-full truncate rounded-md bg-surface px-2 py-1 font-mono text-code text-muted-foreground shadow-layer-control">
                          {() => jobsDir()}
                        </code>
                      </Show>
                    </div>
                  </Show>
                }
              >
                <ul class="divide-y divide-border overflow-hidden rounded-xl bg-surface shadow-layer-pane">
                  <For each={sortedJobs} keyBy={(job) => job.id}>
                    {(jobAccessor) => {
                      const isBusy = () => busyJobId() === jobAccessor().id;
                      const livePane = () =>
                        findLivePane(read(props.projection), jobAccessor().paneId);
                      return (
                        <li class="flex min-w-0 flex-col items-stretch gap-2 px-3 py-3 transition-colors duration-standard hover:bg-interactive-hover sm:flex-row sm:items-center">
                          <Button
                            type="button"
                            variant="ghost"
                            class="flex h-auto touch:min-h-(--size-touch-target) min-w-0 flex-1 flex-col items-start justify-start gap-1 rounded-md p-0 text-left font-normal whitespace-normal hover:bg-transparent active:bg-transparent"
                            onClick={() => openDetail(untrack(jobAccessor).id)}
                          >
                            <div class="flex w-full min-w-0 items-center gap-2">
                              {() => <JobStatusIcon job={jobAccessor()} />}
                              <span
                                class={() =>
                                  cn(
                                    "min-w-0 truncate text-control font-medium",
                                    !jobAccessor().enabled &&
                                      (jobAccessor().activeRuns ?? 0) === 0 &&
                                      "text-muted-foreground",
                                  )
                                }
                              >
                                {() => jobAccessor().name}
                              </span>
                              {() => {
                                const job = jobAccessor();
                                if ((job.activeRuns ?? 0) > 0) {
                                  return (
                                    <span class="shrink-0 text-caption font-medium text-primary">
                                      {text("jobs.state.running")}
                                    </span>
                                  );
                                }
                                if (job.lastRunState === "failed") {
                                  return (
                                    <span class="shrink-0 text-caption font-medium text-destructive">
                                      {text("jobs.state.error")}
                                    </span>
                                  );
                                }
                                if (!job.enabled) {
                                  return (
                                    <span class="shrink-0 text-caption text-muted-foreground">
                                      {text("jobs.state.disabled")}
                                    </span>
                                  );
                                }
                                return null;
                              }}
                              <Show when={() => Boolean(jobAccessor().hasGate)}>
                                <span class="shrink-0 rounded-full bg-muted px-2 text-caption text-muted-foreground">
                                  Gate
                                </span>
                              </Show>
                            </div>

                            <div class="flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-caption text-muted-foreground">
                              <span>
                                {() =>
                                  (jobAccessor().triggers ?? [])
                                    .map((trigger) => formatTriggerLabel(trigger))
                                    .join(" · ")
                                }
                              </span>
                              <span class="inline-flex items-center gap-1">
                                {() => <TargetIcon target={jobAccessor().target} />}
                                {() => formatTargetLabel(jobAccessor().target)}
                              </span>
                              <Show
                                when={() =>
                                  Boolean(jobAccessor().enabled && jobAccessor().nextRunAt)
                                }
                              >
                                <span class="tabular-nums">
                                  {() =>
                                    text("jobs.list.next", {
                                      time: formatJobTimestamp(jobAccessor().nextRunAt),
                                    })
                                  }
                                </span>
                              </Show>
                            </div>

                            <Show when={() => Boolean(jobAccessor().lastRunAt)}>
                              {() => {
                                const job = jobAccessor();
                                const state = runStateMeta(job.lastRunState);
                                const detailText =
                                  runText(job.lastRunError, job.lastRunErrorLocalized) ||
                                  runText(job.lastRunSummary, job.lastRunSummaryLocalized);
                                return (
                                  <div
                                    class={cn(
                                      "w-full truncate text-caption tabular-nums",
                                      state.tone === "error"
                                        ? "text-destructive"
                                        : "text-muted-foreground",
                                    )}
                                  >
                                    {text("jobs.list.lastRun", {
                                      time: formatJobTimestamp(job.lastRunAt),
                                      state: state.label,
                                    })}
                                    {detailText ? ` · ${detailText}` : ""}
                                  </div>
                                );
                              }}
                            </Show>
                          </Button>

                          <div class="flex shrink-0 items-center justify-end gap-1">
                            <Show when={() => Boolean(livePane())}>
                              <IconButton
                                label={() =>
                                  text("jobs.actions.goToLinkedPaneNamed", {
                                    name: jobAccessor().name,
                                  })
                                }
                                tooltip={text("jobs.actions.goToLinkedPane")}
                                onClick={() => navigateToPane(untrack(jobAccessor).paneId)}
                              >
                                <ArrowUpRight />
                              </IconButton>
                            </Show>
                            <IconButton
                              label={() =>
                                text("jobs.actions.runNowNamed", { name: jobAccessor().name })
                              }
                              tooltip={text("jobs.actions.runNow")}
                              disabled={() => !online() || isBusy()}
                              onClick={() => void runNow(untrack(jobAccessor).id)}
                            >
                              {() =>
                                isRunningNow(jobAccessor().id) ? (
                                  <LoaderCircle class="animate-spin" />
                                ) : (
                                  <Play />
                                )
                              }
                            </IconButton>
                            <Switch
                              aria-label={() =>
                                text("jobs.actions.enableNamed", { name: jobAccessor().name })
                              }
                              checked={() => jobAccessor().enabled}
                              disabled={() => !online() || isBusy()}
                              onCheckedChange={(enabled) =>
                                void toggleEnabled(untrack(jobAccessor).id, enabled)
                              }
                            />
                            <IconButton
                              label={() =>
                                text("jobs.actions.deleteNamed", { name: jobAccessor().name })
                              }
                              tooltip={text("jobs.actions.delete")}
                              disabled={() => !online() || isBusy()}
                              onClick={() => requestDelete(untrack(jobAccessor))}
                            >
                              <Trash2 />
                            </IconButton>
                            <IconButton
                              label={() =>
                                text("jobs.actions.detailsNamed", { name: jobAccessor().name })
                              }
                              onClick={() => openDetail(untrack(jobAccessor).id)}
                            >
                              <ChevronRight />
                            </IconButton>
                          </div>
                        </li>
                      );
                    }}
                  </For>
                </ul>
              </Show>
            </Show>
          </div>
        </Show>
        <AlertDialog
          open={deleteDialogOpen}
          onOpenChange={(next, details) => {
            if (!next) {
              if (untrack(deleting)) details.cancel();
              else deleteDialogOpen.set(false);
            }
          }}
        >
          <AlertDialogContent>
            <AlertDialogTitle>
              {() => text("jobs.delete.title", { name: deletingJob()?.name ?? "" })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {() => {
                const target = deletingJob();
                if (!target) return "";
                return (target.activeRuns ?? 0) > 0
                  ? text("jobs.delete.descriptionRunning")
                  : text("jobs.delete.description");
              }}
            </AlertDialogDescription>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={deleting}>
                {text("jobs.actions.cancel")}
              </AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                disabled={() => !online() || deleting()}
                onClick={() => void confirmDelete()}
              >
                {() => (deleting() ? text("jobs.delete.deleting") : text("jobs.actions.delete"))}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </DialogContent>
    </Dialog>
  );
}
