import {
  type Accessor,
  batch,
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
import { text as localized } from "@/i18n/text";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";
import { Hint } from "@/ui/hint";
import { IconButton } from "@/ui/icon-button";
import {
  ArrowDown,
  ArrowUp,
  Check,
  Download,
  File,
  GitBranch,
  GitCommitHorizontal,
  Globe,
  ListTree,
  LoaderCircle,
  LocateFixed,
  RefreshCw,
  Tag,
} from "@/ui/icons";
import { Input } from "@/ui/input";
import { surfaceActive } from "@/ui/surface";
import { sealedHostRpc } from "../api";
import type { GitResult } from "../generated/protocol";
import { validateGitResult } from "../generated/protocol-validators";
import type {
  GitNetworkAction,
  GitQuery,
  GitQueryRequest,
  GitRevision,
} from "../generated/v3-http-api.schema";
import { diffLines } from "../git-diff";
import { type GraphRow, layoutGraph } from "../git-graph";
import { gitLocation } from "../host-operations";
import { backTargetVisible, nativeBack } from "../native-back";
import "./git-surface.css";
import { Alert } from "@/ui/alert";

type Workbench = Extract<GitResult, { type: "workbench" }>;
type GitFile = Workbench["staged"][number];
type Commit = Workbench["commits"][number];
type Stage = "staged" | "unstaged";
const stageLabels = {
  staged: localized("git.stage.staged"),
  unstaged: localized("git.stage.unstaged"),
} satisfies Record<Stage, string>;
const refLabels = {
  local: localized("git.refs.local"),
  remote: localized("git.refs.remote"),
  tag: localized("git.refs.tag"),
} as const;

type ToolbarAction = GitNetworkAction | "head" | "refresh";

// Disabled actions still receive pointer movement for their Hint.
const ACTION_HINT_CLASS =
  "disabled:pointer-events-auto disabled:hover:bg-transparent disabled:hover:text-inherit";

/** A row chosen in a list: the selected fill and full ink, at the row's own weight. */
const PRESSED_ROW_CLASS = "aria-pressed:bg-interactive-selected aria-pressed:text-foreground";

/** A navigation row: 32px, 44px on touch screens. */
const NAV_ROW_CLASS = cn(
  "w-full justify-start gap-2 rounded-md px-2 text-meta leading-(--control-text-leading) font-normal [&_svg:not([class*='size-'])]:size-4",
  PRESSED_ROW_CLASS,
);

const networkActions = {
  fetch: {
    label: localized("git.actions.fetch"),
    icon: Download,
    failure: (reason: string) => localized("git.actions.fetchFailed", { reason }),
  },
  pull: {
    label: localized("git.actions.pull"),
    icon: ArrowDown,
    failure: (reason: string) => localized("git.actions.pullFailed", { reason }),
  },
  push: {
    label: localized("git.actions.push"),
    icon: ArrowUp,
    failure: (reason: string) => localized("git.actions.pushFailed", { reason }),
  },
} satisfies Record<
  GitNetworkAction,
  { label: string; icon: typeof Download; failure: (reason: string) => string }
>;

function actionAvailability(
  action: ToolbarAction,
  data: Workbench | null,
  busy: boolean,
  operation: GitNetworkAction | null,
): { allowed: boolean; hint: string } {
  const blocked = (hint: string) => ({ allowed: false, hint });
  const allowed = (hint: string) => ({ allowed: true, hint });
  if (action === "head")
    return data?.head
      ? allowed(localized("git.availability.head"))
      : blocked(localized("git.availability.noHead"));
  if (operation) return blocked(localized("git.availability.operationRunning"));
  if (action === "refresh")
    return busy
      ? blocked(localized("git.availability.loading"))
      : allowed(localized("git.availability.refresh"));
  if (!data) return blocked(localized("git.availability.notLoaded"));
  if (action === "fetch")
    return data.remotes.length > 0
      ? allowed(localized("git.availability.fetch"))
      : blocked(localized("git.availability.noRemote"));
  if (!data.head || data.branch === "Detached HEAD")
    return blocked(localized("git.availability.needsBranch"));
  if (!data.upstream) return blocked(localized("git.availability.needsUpstream"));
  if (action === "pull") {
    if (data.staged.length || data.unstaged.length)
      return blocked(localized("git.availability.dirtyPull"));
    return allowed(localized("git.availability.pull", { upstream: data.upstream }));
  }
  return allowed(localized("git.availability.push", { upstream: data.upstream }));
}

const colors = [
  "var(--git-lane-1)",
  "var(--git-lane-2)",
  "var(--git-lane-3)",
  "var(--git-lane-4)",
  "var(--git-lane-5)",
  "var(--git-lane-6)",
];
const color = (lane: number) => colors[lane % colors.length];
const MAX_COMMITS = 5000;

export async function queryGit(
  paneId: string,
  query: GitQuery,
  signal?: AbortSignal,
): Promise<GitResult> {
  const target = gitLocation(paneId);
  if (!target) throw new Error(localized("git.errors.hostMissing"));
  const result: unknown = await sealedHostRpc(
    target.daemonId,
    "gitQuery",
    {
      paneId,
      path: target.path,
      query,
    } satisfies GitQueryRequest,
    "result",
    {
      signal,
      paneId,
      headers: query.type === "network" ? { "X-Stoa-Git-Transfer": "1" } : undefined,
    },
  );
  if (!validateGitResult(result)) throw new Error(localized("git.errors.unreadable"));
  const value = result as GitResult;
  if (value.type === "error") throw new Error(value.message);
  return value;
}

const message = (error: unknown, fallback: string) =>
  error instanceof Error ? error.message : fallback;

/** A Git Pane: the repository's branches, commit graph and changes, with fetch, pull and push. */
export function GitSurface(props: {
  paneId: string;
  path: MaybeAccessor<string>;
  load?: typeof queryGit;
}): Child {
  const load = props.load ?? queryGit;
  const active = surfaceActive();
  const data = signal<Workbench | null>(null);
  const limit = signal(200);
  const refresh = signal(0);
  const busy = signal(false);
  const error = signal("");
  const operationError = signal("");
  const notice = signal("");
  const operation = signal<GitNetworkAction | null>(null);
  const mode = signal<"history" | "changes">("history");
  const selected = signal("");
  const filter = signal("");
  const sidebar = signal(false);
  const target = signal("");
  let requestedLimit = 200;
  let root: HTMLElement | undefined;
  let historyViewport: HTMLElement | undefined;

  const reload = () => refresh.update((value) => value + 1);
  const graph = computed(() => layoutGraph(data()?.commits ?? []));
  const loaded = computed(() => data() !== null);
  const hasSelection = computed(() => selected() !== "");
  const hasMore = computed(() => Boolean(data()?.hasMore));
  const availability = (action: ToolbarAction) =>
    actionAvailability(action, data(), busy(), operation());

  nativeBack({
    enabled: () => active() && sidebar(),
    priority: 10,
    available: () =>
      backTargetVisible(root?.querySelector<HTMLElement>(".git-sidebar-toggle") ?? null),
    dismiss: () => sidebar.set(false),
  });

  // The repository snapshot: reloads on a refresh, a larger history and once an operation ends.
  effect(() => {
    if (!active() || operation()) return;
    const wanted = limit();
    refresh();
    const abort = new AbortController();
    onCleanup(() => abort.abort());
    untrack(() => {
      busy.set(true);
      error.set("");
    });
    load(props.paneId, { type: "workbench", limit: wanted }, abort.signal)
      .then((value) => {
        if (abort.signal.aborted || value.type !== "workbench") return;
        batch(() => {
          data.set(value);
          selected.update((current) => current || value.head || value.commits[0]?.oid || "");
        });
      })
      .catch((reason: unknown) => {
        if (!abort.signal.aborted) error.set(message(reason, localized("git.errors.loadFailed")));
      })
      .finally(() => {
        if (!abort.signal.aborted) busy.set(false);
      });
  });

  const loadOlderCommits = () => {
    const element = historyViewport;
    const current = untrack(data);
    if (
      !untrack(active) ||
      untrack(mode) !== "history" ||
      !current?.hasMore ||
      untrack(busy) ||
      untrack(error) ||
      untrack(operation) ||
      untrack(target) ||
      untrack(limit) >= MAX_COMMITS ||
      requestedLimit > untrack(limit) ||
      !element ||
      element.clientHeight <= 0 ||
      element.scrollHeight - element.scrollTop - element.clientHeight > 160
    )
      return;
    requestedLimit = Math.min(untrack(limit) + 200, MAX_COMMITS);
    batch(() => {
      busy.set(true);
      limit.set(requestedLimit);
    });
  };
  // A short history that leaves the viewport unfilled loads more without a scroll.
  effect(() => {
    data();
    busy();
    const frame = requestAnimationFrame(loadOlderCommits);
    onCleanup(() => cancelAnimationFrame(frame));
  });

  effect(() => {
    if (!active()) return;
    const focus = () => {
      if (document.visibilityState === "visible" && !untrack(operation)) reload();
    };
    window.addEventListener("focus", focus);
    onCleanup(() => window.removeEventListener("focus", focus));
  });

  // Locating a commit grows the history until the commit is in it.
  effect(() => {
    const oid = target();
    const current = data();
    if (!oid || !current) return;
    const isBusy = busy();
    untrack(() => {
      const row = root?.querySelector<HTMLElement>(`[data-git-oid="${oid}"]`);
      if (row) {
        row.scrollIntoView({ block: "center", inline: "nearest" });
        batch(() => {
          selected.set(oid);
          target.set("");
        });
      } else if (current.hasMore && limit() < MAX_COMMITS && !isBusy) {
        limit.update((value) => Math.min(value + 400, MAX_COMMITS));
      } else if (!isBusy) {
        batch(() => {
          notice.set(localized("git.history.outOfRange"));
          selected.set(oid);
          target.set("");
        });
      }
    });
  });

  async function run(action: GitNetworkAction) {
    if (!untrack(() => availability(action).allowed)) return;
    const current = untrack(data);
    if (!current) throw new Error("Git action requires a workbench");
    batch(() => {
      operation.set(action);
      operationError.set("");
      error.set("");
      notice.set("");
    });
    try {
      const result = await load(props.paneId, {
        type: "network",
        action,
        operationId: crypto.randomUUID(),
        expectedHead: current.head,
        expectedBranch: current.branch === "Detached HEAD" ? "" : current.branch,
      });
      if (result.type === "operation") notice.set(result.message);
    } catch (reason) {
      operationError.set(
        networkActions[action].failure(message(reason, localized("git.errors.unknown"))),
      );
    } finally {
      batch(() => {
        operation.set(null);
        reload();
      });
    }
  }

  function locate(oid: string) {
    batch(() => {
      mode.set("history");
      target.set(oid);
      sidebar.set(false);
    });
  }

  const selectedCommit = () => data()?.commits.find((commit) => commit.oid === selected());
  const changed = () =>
    new Set([...(data()?.staged ?? []), ...(data()?.unstaged ?? [])].map((file) => file.path)).size;
  const refs = () =>
    data()?.refs.filter((ref) => ref.name.toLowerCase().includes(filter().toLowerCase())) ?? [];
  return (
    <section
      ref={(element) => {
        root = element;
      }}
      class="git-surface"
      aria-label={localized("git.repository")}
    >
      <header class="git-toolbar">
        <IconButton
          label={localized("git.toolbar.branches")}
          // Shown once the Pane is too narrow for the branch sidebar.
          class="git-sidebar-toggle hidden [@container(max-width:800px)]:inline-flex [@media(max-width:700px)]:inline-flex"
          onClick={() => sidebar.update((open) => !open)}
          aria-expanded={() => String(sidebar())}
        >
          <ListTree />
        </IconButton>
        <div class="git-network-actions">
          {(["fetch", "pull", "push"] as const).map((action) => {
            const { label, icon: Icon } = networkActions[action];
            const state = computed(() => availability(action));
            const count = () =>
              action === "pull" ? data()?.behind : action === "push" ? data()?.ahead : 0;
            return (
              <Hint text={() => state().hint}>
                {(trigger) => (
                  <Button
                    {...trigger}
                    variant="ghost"
                    class={cn(
                      ACTION_HINT_CLASS,
                      "grid content-action-layout h-12 gap-1 rounded-md px-3 py-1 text-caption leading-(--control-text-leading) [@container(max-width:800px)]:px-2 [@media(max-width:700px)]:px-2",
                    )}
                    disabled={() => !state().allowed}
                    onClick={() => void run(action)}
                  >
                    <span class="git-network-label">
                      <Icon />
                      {label}
                    </span>
                    <Show when={count}>
                      {(value) => <span data-content-actions="">{value}</span>}
                    </Show>
                  </Button>
                )}
              </Hint>
            );
          })}
        </div>
        <Hint text={() => read(props.path)}>
          {(trigger) => (
            <div {...trigger} class="git-repository">
              <strong>{() => read(props.path).split(/[\\/]/).filter(Boolean).at(-1)}</strong>
              <span>
                <GitBranch size={13} />
                {() => {
                  const branch = data()?.branch;
                  return branch === "Detached HEAD"
                    ? localized("git.toolbar.detachedHead")
                    : (branch ?? localized("git.toolbar.loading"));
                }}
              </span>
            </div>
          )}
        </Hint>
        <IconButton
          label={localized("git.availability.head")}
          tooltip={() => availability("head").hint}
          class={ACTION_HINT_CLASS}
          disabled={() => !availability("head").allowed}
          onClick={() => {
            const head = untrack(data)?.head;
            if (head) locate(head);
          }}
        >
          <LocateFixed />
        </IconButton>
        <IconButton
          label={localized("git.availability.refresh")}
          tooltip={() => availability("refresh").hint}
          class={ACTION_HINT_CLASS}
          disabled={() => !availability("refresh").allowed}
          onClick={reload}
        >
          <RefreshCw class={() => (busy() || operation() ? "animate-spin" : "")} />
        </IconButton>
      </header>
      <Show when={operation}>
        {(action) => (
          <div role="status" class="git-notice">
            {localized("git.operation.inProgress", { action: networkActions[action()].label })}
          </div>
        )}
      </Show>
      {() =>
        operationError() || error() ? (
          <Alert class="m-2">{operationError() || error()}</Alert>
        ) : notice() ? (
          <div role="status" class="git-notice">
            {notice()}
          </div>
        ) : null
      }
      <div class="git-workbench">
        <aside
          class={() => `git-sidebar ${sidebar() ? "is-open" : ""}`}
          aria-label={localized("git.nav.label")}
        >
          <nav class="git-nav">
            <Button
              variant="ghost"
              class={NAV_ROW_CLASS}
              aria-pressed={() => String(mode() === "changes")}
              onClick={() =>
                batch(() => {
                  mode.set("changes");
                  sidebar.set(false);
                })
              }
            >
              <File />
              {localized("git.nav.localChanges")} <span class="git-count">{() => changed()}</span>
            </Button>
            <Button
              variant="ghost"
              class={NAV_ROW_CLASS}
              aria-pressed={() => String(mode() === "history")}
              onClick={() =>
                batch(() => {
                  mode.set("history");
                  sidebar.set(false);
                })
              }
            >
              <GitCommitHorizontal />
              {localized("git.nav.allCommits")}
            </Button>
          </nav>
          <div class="git-filter">
            <Input
              aria-label={localized("git.nav.filter")}
              placeholder={localized("git.nav.filter")}
              class="h-[30px] text-caption leading-(--control-text-leading)"
              value={filter}
              onInput={(event) => filter.set(event.currentTarget.value)}
            />
          </div>
          <For each={["local", "remote", "tag"] as const}>
            {(kind) => (
              <section class="git-ref-group" aria-label={refLabels[kind()]}>
                <h3>{refLabels[kind()]}</h3>
                <For
                  each={() => refs().filter((ref) => ref.kind === kind())}
                  keyBy={(ref) => `${ref.kind}:${ref.name}`}
                  fallback={<p class="git-none">{localized("git.nav.none")}</p>}
                >
                  {(ref) => (
                    <Hint text={() => ref().name}>
                      {(trigger) => (
                        <Button
                          {...trigger}
                          variant="ghost"
                          size="sm"
                          touch="grow"
                          class={() =>
                            cn(
                              NAV_ROW_CLASS,
                              ref().current && "bg-interactive-selected text-foreground",
                            )
                          }
                          onClick={() => locate(untrack(ref).oid)}
                        >
                          {() =>
                            ref().current ? (
                              <Check />
                            ) : kind() === "remote" ? (
                              <Globe />
                            ) : kind() === "tag" ? (
                              <Tag />
                            ) : (
                              <GitBranch />
                            )
                          }
                          <span class="truncate">{() => ref().name}</span>
                          {() => {
                            const current = data();
                            return ref().current && (current?.ahead || current?.behind) ? (
                              <small class="ml-auto text-muted-foreground">
                                {current.ahead ? `${current.ahead}↑` : ""}
                                {current.behind ? ` ${current.behind}↓` : ""}
                              </small>
                            ) : null;
                          }}
                        </Button>
                      )}
                    </Hint>
                  )}
                </For>
              </section>
            )}
          </For>
        </aside>
        <main class="git-main">
          {() =>
            mode() === "history" ? (
              <History />
            ) : loaded() ? (
              <Changes
                paneId={props.paneId}
                local={() => data() as Workbench}
                load={load}
                refresh={refresh}
              />
            ) : (
              <p class="git-empty">{localized("git.changes.loadingLocal")}</p>
            )
          }
        </main>
      </div>
    </section>
  );

  function History(): Child {
    return [
      <section
        ref={(element) => {
          historyViewport = element;
          const observer = new ResizeObserver(loadOlderCommits);
          observer.observe(element);
          onCleanup(() => {
            observer.disconnect();
            if (historyViewport === element) historyViewport = undefined;
          });
        }}
        class="git-history"
        aria-label={localized("git.history.label")}
        aria-busy={() => String(busy())}
        onScroll={loadOlderCommits}
      >
        <div class="git-graph-heading">
          <span>
            {() => localized("git.history.graph", { count: data()?.commits.length ?? 0 })}
          </span>
          <span>{localized("git.history.author")}</span>
          <span>{localized("git.history.commit")}</span>
          <span>{localized("git.history.date")}</span>
        </div>
        <div class="git-commits">
          <For each={() => data()?.commits ?? []} keyBy={(commit) => commit.oid}>
            {(commit, index) => <CommitRow commit={commit} row={() => graph().rows[index()]} />}
          </For>
          {() =>
            !data() && !error() ? <p class="git-empty">{localized("git.history.loading")}</p> : null
          }
          {() =>
            data()?.commits.length === 0 ? (
              <p class="git-empty">{localized("git.history.empty")}</p>
            ) : null
          }
          {() =>
            hasMore() ? (
              <div
                class="flex min-h-10 items-center justify-center gap-2 text-caption text-muted-foreground"
                role="status"
              >
                {() =>
                  error() ? (
                    <Button variant="ghost" size="sm" onClick={reload}>
                      {localized("git.history.retry")}
                    </Button>
                  ) : busy() ? (
                    [
                      <LoaderCircle class="size-4 animate-spin" />,
                      localized("git.history.loadingOlder"),
                    ]
                  ) : limit() >= MAX_COMMITS ? (
                    localized("git.history.limit")
                  ) : (
                    localized("git.history.scrollForMore")
                  )
                }
              </div>
            ) : null
          }
        </div>
      </section>,
      () =>
        hasSelection() ? (
          <div class="git-bottom">
            <div class="git-detail-heading">
              <strong>{localized("git.changes.title")}</strong>
              <span>{() => selectedCommit()?.subject ?? selected().slice(0, 7)}</span>
              <small>{() => selectedCommit()?.author}</small>
            </div>
            {() => {
              // A new selection is a new commit's Changes, as a fresh component.
              const oid = selected();
              return (
                <Changes
                  paneId={props.paneId}
                  revision={{ type: "commit", oid }}
                  load={load}
                  refresh={refresh}
                />
              );
            }}
          </div>
        ) : null,
    ];
  }

  function CommitRow(rowProps: {
    commit: Accessor<Commit>;
    row: Accessor<GraphRow | undefined>;
  }): Child {
    const { commit, row } = rowProps;
    const current = () => commit().oid === data()?.head;
    return (
      <Hint
        text={
          <span class="grid gap-1">
            <span>{() => commit().subject}</span>
            <span class="opacity-70">
              {() => `${commit().author} · ${commit().date} · ${commit().oid.slice(0, 7)}`}
            </span>
          </span>
        }
      >
        {(trigger) => (
          <Button
            {...trigger}
            data-git-oid={() => commit().oid}
            variant="ghost"
            class={() =>
              cn(
                "git-commit grid h-8 w-full grid-cols-[minmax(340px,1fr)_130px_80px_100px] rounded-none pr-3 pl-0 text-left text-meta leading-(--control-text-leading) font-normal aria-pressed:bg-interactive-selected",
                current() && "font-medium",
              )
            }
            aria-pressed={() => String(selected() === commit().oid)}
            onClick={() => selected.set(untrack(commit).oid)}
          >
            <span class="git-commit-summary">
              <GraphCell row={row} current={current} width={() => graph().width} />
              <span class="git-subject">
                {() =>
                  current() ? (
                    <span class="git-ref-badge head">
                      <Check size={12} />
                      HEAD
                    </span>
                  ) : null
                }
                <For
                  each={() => data()?.refs.filter((ref) => ref.oid === commit().oid) ?? []}
                  keyBy={(ref) => `${ref.kind}:${ref.name}`}
                >
                  {(ref) => (
                    <span
                      class={() => `git-ref-badge ${ref().kind} ${ref().current ? "current" : ""}`}
                    >
                      {() =>
                        ref().kind === "tag" ? (
                          <Tag size={11} />
                        ) : ref().kind === "remote" ? (
                          <Globe size={11} />
                        ) : null
                      }
                      {() => ref().name}
                    </span>
                  )}
                </For>
                <span>{() => commit().subject}</span>
              </span>
            </span>
            <span class="git-author">{() => commit().author}</span>
            <span class="git-sha">{() => commit().oid.slice(0, 7)}</span>
            <span class="git-date">{() => commit().date.slice(0, 10)}</span>
          </Button>
        )}
      </Hint>
    );
  }
}

function GraphCell(props: {
  row: Accessor<GraphRow | undefined>;
  current: Accessor<boolean>;
  width: Accessor<number>;
}): Child {
  return (
    <svg
      width={() => String(props.width())}
      height="32"
      style={() => ({ width: `${props.width()}px`, height: "32px" })}
      class="git-graph-row"
      aria-hidden="true"
    >
      {() => {
        const row = props.row();
        if (!row) return null;
        const x = (lane: number) => lane * 18 + 14;
        return [
          row.edges.map((edge) => (
            <path
              d={
                edge.through
                  ? `M ${x(edge.from)} 0 L ${x(edge.from)} 16 C ${x(edge.from)} 25 ${x(edge.to)} 24 ${x(edge.to)} 32`
                  : `M ${x(edge.from)} 16 C ${x(edge.from)} 25 ${x(edge.to)} 24 ${x(edge.to)} 32`
              }
              stroke={color(edge.through ? edge.from : edge.to)}
              stroke-width="1.7"
              fill="none"
            />
          )),
          row.incoming ? (
            <path d={`M ${x(row.lane)} 0 V 16`} stroke={color(row.lane)} stroke-width="1.7" />
          ) : null,
          props.current() ? (
            <circle
              cx={x(row.lane)}
              cy="16"
              r="7"
              stroke={color(row.lane)}
              fill="none"
              stroke-width="1.5"
            />
          ) : null,
          <circle cx={x(row.lane)} cy="16" r="3.5" fill={color(row.lane)} />,
        ];
      }}
    </svg>
  );
}

function Changes(props: {
  paneId: string;
  revision?: GitRevision;
  local?: Accessor<Workbench>;
  load: typeof queryGit;
  refresh: Accessor<number>;
}): Child {
  const active = surfaceActive();
  const files = signal<GitFile[]>([]);
  const selection = signal<{ file: string; stage: Stage } | null>(null, {
    equals: (a, b) => a?.file === b?.file && a?.stage === b?.stage,
  });
  const text = signal("");
  const error = signal("");
  const busy = signal(false);
  const { local, revision } = props;

  // A commit's changed files.
  effect(() => {
    if (!active() || local || !revision) return;
    props.refresh();
    const abort = new AbortController();
    onCleanup(() => abort.abort());
    untrack(() => {
      error.set("");
      busy.set(true);
    });
    props
      .load(props.paneId, { type: "files", revision }, abort.signal)
      .then((value) => {
        if (abort.signal.aborted || value.type !== "files") return;
        batch(() => {
          files.set(value.files);
          selection.update((current) =>
            value.files.some((file) => file.path === current?.file)
              ? current
              : value.files[0]
                ? { file: value.files[0].path, stage: "unstaged" }
                : null,
          );
        });
      })
      .catch((reason: unknown) => {
        if (!abort.signal.aborted) error.set(message(reason, localized("git.changes.filesFailed")));
      })
      .finally(() => {
        if (!abort.signal.aborted) busy.set(false);
      });
  });

  // The local changes keep the selected file while it is still changed.
  effect(() => {
    if (!local) return;
    const workbench = local();
    selection.update((current) =>
      current && workbench[current.stage].some((file) => file.path === current.file)
        ? current
        : workbench.unstaged[0]
          ? { file: workbench.unstaged[0].path, stage: "unstaged" }
          : workbench.staged[0]
            ? { file: workbench.staged[0].path, stage: "staged" }
            : null,
    );
  });

  // The selected file's diff.
  effect(() => {
    const chosen = selection();
    if (!active() || !chosen) {
      text.set("");
      return;
    }
    props.refresh();
    if (local) local();
    const abort = new AbortController();
    onCleanup(() => abort.abort());
    untrack(() =>
      batch(() => {
        busy.set(true);
        text.set("");
        error.set("");
      }),
    );
    const source: GitRevision = local ? { type: chosen.stage } : (revision ?? { type: "unstaged" });
    props
      .load(props.paneId, { type: "fileDiff", revision: source, path: chosen.file }, abort.signal)
      .then((value) => {
        if (!abort.signal.aborted && value.type === "diff") text.set(value.text);
      })
      .catch((reason: unknown) => {
        if (!abort.signal.aborted) error.set(message(reason, localized("git.changes.diffFailed")));
      })
      .finally(() => {
        if (!abort.signal.aborted) busy.set(false);
      });
  });

  const lines = computed(() =>
    diffLines(text()).filter(
      (line) => line.kind !== "meta" || !/^(diff --git|index |--- |\+\+\+ )/.test(line.text),
    ),
  );

  const fileList = (items: Accessor<GitFile[]>, stage: Stage, label: string): Child => (
    <section class="git-file-group" aria-label={label}>
      <h3>
        {label}
        <span>{() => items().length}</span>
      </h3>
      <For
        each={items}
        keyBy={(file) => file.path}
        fallback={<p class="git-none">{localized("git.changes.none")}</p>}
      >
        {(file) => (
          <Hint text={() => file().path}>
            {(trigger) => (
              <Button
                {...trigger}
                variant="ghost"
                class={cn(
                  "git-file h-11 w-full justify-start gap-2 rounded-none px-3 text-caption leading-(--control-text-leading)",
                  PRESSED_ROW_CLASS,
                )}
                aria-pressed={() =>
                  String(selection()?.file === file().path && selection()?.stage === stage)
                }
                onClick={() => selection.set({ file: untrack(file).path, stage })}
              >
                <span class={() => `git-file-status status-${file().status}`}>
                  {() => (file().status === "?" ? "+" : file().status)}
                </span>
                <span class="git-file-description">
                  <span>{() => file().path.split("/").at(-1)}</span>
                  <small>
                    {() =>
                      file().path.includes("/")
                        ? file().path.slice(0, file().path.lastIndexOf("/"))
                        : "/"
                    }
                  </small>
                </span>
              </Button>
            )}
          </Hint>
        )}
      </For>
    </section>
  );

  return (
    <section
      class={local ? "git-changes-view is-local" : "git-changes-view "}
      aria-label={local ? localized("git.nav.localChanges") : localized("git.changes.commitLabel")}
    >
      <div class="git-files">
        {local
          ? [
              fileList(() => local().unstaged, "unstaged", stageLabels.unstaged),
              fileList(() => local().staged, "staged", stageLabels.staged),
            ]
          : fileList(files, "unstaged", localized("git.changes.changedFiles"))}
      </div>
      <div class="git-patch">
        <header class="git-patch-heading">
          <File size={14} />
          <span>{() => selection()?.file ?? localized("git.changes.selectFile")}</span>
          {() => {
            const chosen = selection();
            return local && chosen ? <small>{stageLabels[chosen.stage]}</small> : null;
          }}
        </header>
        {() =>
          error() ? (
            <Alert class="m-3">{error()}</Alert>
          ) : busy() ? (
            <p role="status" class="git-empty">
              {localized("git.changes.loadingDiff")}
            </p>
          ) : !selection() ? (
            <p class="git-empty">{localized("git.changes.noFiles")}</p>
          ) : !text() ? (
            <p class="git-empty">{localized("git.changes.noText")}</p>
          ) : (
            <section class="git-diff" aria-label={localized("git.changes.diffLabel")}>
              <table>
                <tbody>
                  {lines().map((line) => (
                    <tr class={`git-diff-${line.kind}`}>
                      <td class="git-line-number">{line.old}</td>
                      <td class="git-line-number">{line.next}</td>
                      <td class="git-line-sign">
                        {line.kind === "add" ? "+" : line.kind === "remove" ? "−" : ""}
                      </td>
                      <td class="git-line-text">{line.text || " "}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )
        }
      </div>
    </section>
  );
}
