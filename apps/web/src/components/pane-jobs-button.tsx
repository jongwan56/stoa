import {
  type Child,
  computed,
  For,
  type MaybeAccessor,
  read,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import { text } from "@/i18n/text";
import { Alert } from "@/ui/alert";
import { Button } from "@/ui/button";
import { IconButton } from "@/ui/icon-button";
import { ChevronRight, Clock, LoaderCircle, Play } from "@/ui/icons";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/ui/popover";
import { Switch } from "@/ui/switch";
import { Tooltip } from "@/ui/tooltip";
import type { DaemonConnectionStatus } from "../generated/v3-server-message.schema";
import { cn } from "../lib/utils";
import { type PaneJobLink, paneJobRoleLabel, paneJobsIndicator, useHostJobs } from "../pane-jobs";
import { messageOf } from "../workspace-shell/error-message";
import {
  formatJobTimestamp,
  formatTriggerLabel,
  JobStatusIcon,
  runStateMeta,
  runText,
} from "./host-jobs-dialog";

export interface PaneJobsButtonProps {
  daemonId: MaybeAccessor<string>;
  daemonStatus: MaybeAccessor<DaemonConnectionStatus>;
  daemonSleeping?: MaybeAccessor<boolean>;
  paneId: MaybeAccessor<string>;
  /** Renders a 44px round icon button for the compact mobile header. */
  mobile?: boolean;
  /** Optional override for fixture comparisons without a HostJobsProvider. */
  linksOverride?: MaybeAccessor<readonly PaneJobLink[]>;
  class?: string;
}

/**
 * Quiet contextual Pane-header control shown only when one or more Host automations actively
 * target or watch this Pane. Opens a compact Popover for quick inspection, toggle and run-now,
 * with direct jump into `HostJobsDialog`.
 */
export function PaneJobsButton(props: PaneJobsButtonProps): Child {
  const hostJobs = useHostJobs();
  const open = signal(false);
  const busy = signal<{ jobId: string; kind: "toggle" | "run" } | null>(null);
  const actionError = signal<string | null>(null);

  const online = computed(
    () => read(props.daemonStatus) === "online" && !read(props.daemonSleeping),
  );
  const links = computed<readonly PaneJobLink[]>(() => {
    if (props.linksOverride) return read(props.linksOverride);
    const daemonId = read(props.daemonId);
    const paneId = read(props.paneId);
    if (!daemonId || !paneId) return [];
    return hostJobs.linkedJobsForPane(daemonId, paneId);
  });
  const indicator = computed(() => {
    const items = links();
    return items.length > 0 ? paneJobsIndicator(items) : null;
  });

  async function toggleEnabled(jobId: string, enabled: boolean) {
    const daemonId = read(props.daemonId);
    if (!daemonId || !untrack(online) || untrack(busy)) return;
    busy.set({ jobId, kind: "toggle" });
    actionError.set(null);
    try {
      await hostJobs.setEnabled(daemonId, jobId, enabled);
    } catch (reason) {
      actionError.set(messageOf(reason));
    } finally {
      busy.set(null);
    }
  }

  async function runNow(jobId: string) {
    const daemonId = read(props.daemonId);
    if (!daemonId || !untrack(online) || untrack(busy)) return;
    busy.set({ jobId, kind: "run" });
    actionError.set(null);
    try {
      await hostJobs.runNow(daemonId, jobId);
    } catch (reason) {
      actionError.set(messageOf(reason));
    } finally {
      busy.set(null);
    }
  }

  function openDetail(jobId: string) {
    open.set(false);
    hostJobs.openJobs(jobId);
  }

  function openAll() {
    open.set(false);
    hostJobs.openJobs(null);
  }

  return (
    <Show when={() => links().length > 0}>
      <Popover
        open={open}
        onOpenChange={(next) => {
          open.set(next);
          if (!next) actionError.set(null);
        }}
      >
        {props.mobile ? (
          <PopoverTrigger>
            {(trigger) => (
              <IconButton
                {...trigger}
                label={() => indicator()?.tooltip ?? text("jobs.pane.title")}
                class={() =>
                  cn(
                    "pane-jobs-button relative size-11 flex-none rounded-full text-muted-foreground hover:bg-interactive-hover hover:text-foreground active:bg-interactive-pressed [&>svg]:size-5",
                    indicator()?.tone === "running" && "text-primary",
                    indicator()?.tone === "error" && "text-destructive",
                    props.class,
                  )
                }
              >
                <Clock />
                <Show
                  when={() => {
                    const tone = indicator()?.tone;
                    return tone === "running" || tone === "error";
                  }}
                >
                  <span
                    aria-hidden="true"
                    class={() =>
                      cn(
                        "pointer-events-none absolute top-2 right-2 size-2 rounded-full ring-2 ring-surface",
                        indicator()?.tone === "error" ? "bg-destructive" : "bg-primary",
                      )
                    }
                  />
                </Show>
              </IconButton>
            )}
          </PopoverTrigger>
        ) : (
          <Tooltip content={() => (open() ? null : (indicator()?.tooltip ?? ""))}>
            {(hint) => (
              <PopoverTrigger>
                {(trigger) => (
                  <Button
                    {...trigger}
                    ref={(node) => {
                      trigger.ref(node);
                      hint.ref(node);
                    }}
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label={() => indicator()?.tooltip ?? text("jobs.pane.title")}
                    class={() => {
                      const tone = indicator()?.tone ?? "active";
                      return cn(
                        "pane-jobs-button mr-1 h-7 max-w-56 gap-1 rounded-control px-2 text-caption font-medium [&_svg]:size-3.5",
                        tone === "running" &&
                          "bg-info-surface text-link hover:bg-info-surface hover:text-link active:bg-info-surface aria-expanded:bg-info-surface aria-expanded:text-link",
                        tone === "error" &&
                          "bg-danger-surface text-destructive hover:bg-danger-surface hover:text-destructive active:bg-danger-surface aria-expanded:bg-danger-surface aria-expanded:text-destructive",
                        tone === "active" &&
                          "bg-field text-muted-foreground hover:bg-field-hover hover:text-foreground aria-expanded:bg-interactive-selected aria-expanded:text-foreground",
                        tone === "muted" &&
                          "bg-transparent text-muted-foreground hover:bg-interactive-hover hover:text-foreground aria-expanded:bg-interactive-selected aria-expanded:text-foreground",
                        props.class,
                      );
                    }}
                  >
                    <Clock class="shrink-0" />
                    <span class="pane-jobs-label min-w-0 truncate">
                      {() => indicator()?.chipLabel ?? ""}
                    </span>
                    <Show
                      when={() => {
                        const tone = indicator()?.tone;
                        return tone === "running" || tone === "error";
                      }}
                    >
                      <span class="pane-jobs-status shrink-0">
                        {() =>
                          `· ${indicator()?.tone === "error" ? text("jobs.state.error") : text("jobs.state.running")}`
                        }
                      </span>
                    </Show>
                  </Button>
                )}
              </PopoverTrigger>
            )}
          </Tooltip>
        )}

        <PopoverContent
          align="end"
          sideOffset={6}
          collisionPadding={12}
          class="w-[min(23rem,calc(100vw-2rem))] max-h-[min(28rem,var(--available-height))]"
        >
          <div class="flex items-center justify-between gap-2 px-4 pt-3 pb-2">
            <div class="flex min-w-0 items-center gap-2">
              <PopoverTitle class="text-control font-semibold">
                {text("jobs.pane.title")}
              </PopoverTitle>
              <span class="text-caption tabular-nums text-muted-foreground">
                {() => links().length}
              </span>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              class="h-7 px-2 text-caption text-muted-foreground hover:text-foreground"
              onClick={openAll}
            >
              {text("jobs.pane.viewAll")}
            </Button>
          </div>

          <Show when={actionError}>
            <Alert class="mx-3 mb-2">{() => actionError() ?? ""}</Alert>
          </Show>

          <ul class="m-0 divide-y divide-border overflow-y-auto px-2 pb-2 list-none">
            <For each={links} keyBy={(link) => link.job.id}>
              {(linkAccessor) => {
                const job = () => linkAccessor().job;
                const isBusy = () => busy()?.jobId === job().id;
                const isRunningNow = () => {
                  const current = busy();
                  return current?.jobId === job().id && current.kind === "run";
                };
                const filteredTriggers = () => {
                  const paneId = read(props.paneId);
                  return (job().triggers ?? []).filter(
                    (trigger) => !trigger.trim().startsWith(`pane: ${paneId}`),
                  );
                };
                return (
                  <li class="flex min-w-0 items-start gap-2 rounded-md px-2 py-2 transition-colors duration-fast hover:bg-interactive-hover">
                    <Button
                      type="button"
                      variant="ghost"
                      class="flex h-auto touch:min-h-(--size-touch-target) min-w-0 flex-1 flex-col items-start justify-start gap-1 rounded-md p-0 text-left font-normal whitespace-normal hover:bg-transparent active:bg-transparent"
                      onClick={() => openDetail(untrack(job).id)}
                    >
                      <div class="flex w-full min-w-0 items-center gap-2">
                        {() => <JobStatusIcon job={job()} />}
                        <span
                          class={() =>
                            cn(
                              "min-w-0 truncate text-control font-medium",
                              !job().enabled &&
                                (job().activeRuns ?? 0) === 0 &&
                                "text-muted-foreground",
                            )
                          }
                        >
                          {() => job().name}
                        </span>
                      </div>

                      <div class="flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-caption text-muted-foreground">
                        <span class="rounded-md bg-field px-2 text-foreground">
                          {() => paneJobRoleLabel(linkAccessor())}
                        </span>
                        <Show when={() => filteredTriggers().length > 0}>
                          <span>
                            {() =>
                              filteredTriggers()
                                .map((trigger) => formatTriggerLabel(trigger))
                                .join(" · ")
                            }
                          </span>
                        </Show>
                        <Show when={() => Boolean(job().enabled && job().nextRunAt)}>
                          <span class="tabular-nums">
                            {() =>
                              text("jobs.list.next", { time: formatJobTimestamp(job().nextRunAt) })
                            }
                          </span>
                        </Show>
                      </div>

                      <Show when={() => Boolean(job().lastRunAt)}>
                        {() => {
                          const current = job();
                          const state = runStateMeta(current.lastRunState);
                          const detailText =
                            runText(current.lastRunError, current.lastRunErrorLocalized) ||
                            runText(current.lastRunSummary, current.lastRunSummaryLocalized);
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
                                time: formatJobTimestamp(current.lastRunAt),
                                state: state.label,
                              })}
                              {detailText ? ` · ${detailText}` : ""}
                            </div>
                          );
                        }}
                      </Show>
                    </Button>

                    <div class="flex shrink-0 items-center gap-1 pt-0">
                      <IconButton
                        label={() => text("jobs.actions.runNowNamed", { name: job().name })}
                        tooltip={text("jobs.actions.runNow")}
                        size="icon-sm"
                        disabled={() => !online() || Boolean(busy())}
                        onClick={() => void runNow(untrack(job).id)}
                      >
                        {() => (isRunningNow() ? <LoaderCircle class="animate-spin" /> : <Play />)}
                      </IconButton>
                      <Switch
                        aria-label={() => text("jobs.actions.enableNamed", { name: job().name })}
                        checked={() => job().enabled}
                        disabled={() => !online() || isBusy()}
                        onCheckedChange={(enabled) => void toggleEnabled(untrack(job).id, enabled)}
                      />
                      <IconButton
                        label={() => text("jobs.actions.detailsNamed", { name: job().name })}
                        tooltip={text("jobs.actions.details")}
                        size="icon-sm"
                        onClick={() => openDetail(untrack(job).id)}
                      >
                        <ChevronRight />
                      </IconButton>
                    </div>
                  </li>
                );
              }}
            </For>
          </ul>
        </PopoverContent>
      </Popover>
    </Show>
  );
}
