/**
 * The list an agent command typed in a Stoa Terminal opens in its Pane when it resumes a session
 * it does not name, such as `claude --resume`: the agent's stored sessions newest first, in the
 * command's directory or in all of them, searchable. Pressing one opens it in the Pane, as the
 * command would have opened it.
 */
import { toErrorMessage } from "@stoa/agent-core/request-error";
import { type Child, computed, effect, For, onCleanup, Show, signal, untrack } from "@stoa/view";
import { locale, text } from "@/i18n/text";
import { Alert } from "@/ui/alert";
import { Button } from "@/ui/button";
import { Hint } from "@/ui/hint";
import { History, LoaderCircle } from "@/ui/icons";
import { Input } from "@/ui/input";
import { agentLabels } from "../host-agents";
import { agentProviderLabel } from "../pane-kind";
import { createSearch, type SearchEntry } from "../search/text-search";
import { dayLabel } from "./day-label";
import { DelayedSpinner } from "./delayed-spinner";
import { rowTexts, SearchRow, searchKey } from "./search-list";
import { PaneKindIcon } from "./workspace-tree";

/** A stored session as the Host lists it. */
export interface StoredSession {
  threadId: string;
  name: string | null;
  preview: string;
  cwd: string;
  /** Milliseconds since the epoch. */
  updatedAt: number;
  openPaneId: string | null;
}

/** What the command asked for: sessions of every directory, and a search to start with. */
export interface SessionPickerRequest {
  all: boolean;
  query?: string;
}

const timeFormat = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" });
const dayFormat = new Intl.DateTimeFormat(locale, { month: "long", day: "numeric" });
const fullTimeFormat = new Intl.DateTimeFormat(locale, { dateStyle: "long", timeStyle: "short" });

/** When a session was last used: the time today, else the day. */
function when(date: Date, today: Date) {
  return dayLabel(date, today) === text("general.day.today")
    ? timeFormat.format(date)
    : dayFormat.format(date);
}

/** A session's name: its title, else its first request, else that it has neither. */
export function sessionName(session: StoredSession) {
  return session.name?.trim() || session.preview.trim() || text("panes.sessions.untitled");
}

function sessionEntry(session: StoredSession, all: boolean): SearchEntry<StoredSession> {
  const name = sessionName(session);
  return {
    item: session,
    fields: [
      { role: "title", text: name },
      ...(all ? [{ role: "place" as const, text: session.cwd }] : []),
      ...(session.preview.trim() && session.preview.trim() !== name
        ? [{ role: "summary" as const, text: session.preview }]
        : []),
      { role: "detail", text: session.threadId },
    ],
  };
}

export function SessionPicker(props: {
  provider: string;
  cwd: string;
  request: SessionPickerRequest;
  /** Asks the Pane's Host. */
  call(method: string, args: unknown[]): Promise<unknown>;
}): Child {
  const labels = agentLabels();
  const agent = computed(() => agentProviderLabel(props.provider, labels()));
  const all = signal(props.request.all);
  const query = signal(props.request.query ?? "");
  const sessions = signal<StoredSession[]>([]);
  const loading = signal(true);
  const error = signal<{ message: string; retry: boolean } | null>(null);
  const opening = signal<string | null>(null);
  let generation = 0;
  async function load(everywhere: boolean) {
    const current = ++generation;
    loading.set(true);
    error.set(null);
    try {
      const list = (await props.call("listSessions", [{ all: everywhere }])) as StoredSession[];
      if (current === generation) sessions.set(list);
    } catch (reason) {
      if (current === generation) error.set({ message: toErrorMessage(reason), retry: true });
    } finally {
      if (current === generation) loading.set(false);
    }
  }
  effect(() => {
    const everywhere = all();
    untrack(() => void load(everywhere));
  });
  onCleanup(() => {
    generation += 1;
  });
  const entries = computed(() => sessions().map((session) => sessionEntry(session, all())));
  const search = computed(() => createSearch(entries()));
  const rows = computed(() => {
    if (!query().trim()) return entries().map((entry) => ({ entry, texts: rowTexts(entry) }));
    const byId = new Map(entries().map((entry) => [entry.item.threadId, entry]));
    return search()(query()).flatMap((hit) => {
      const entry = byId.get(hit.item.threadId);
      return entry ? [{ entry, texts: rowTexts(entry, hit) }] : [];
    });
  });
  async function open(session: StoredSession) {
    opening.set(session.threadId);
    error.set(null);
    try {
      const result = (await props.call("resumeSession", [{ sessionId: session.threadId }])) as {
        reused?: boolean;
      };
      // A session another Pane already shows stays there; this list stays for another choice.
      // Otherwise the Pane becomes the session's, and the rows stay pressed until it does.
      if (result?.reused) {
        error.set({ message: text("panes.sessions.openElsewhere"), retry: false });
        opening.set(null);
      }
    } catch (reason) {
      error.set({ message: toErrorMessage(reason), retry: false });
      opening.set(null);
    }
  }
  const today = new Date();
  return (
    <section
      aria-label={() => text("panes.sessions.resumeAgent", { agent: agent() })}
      class="mx-auto flex min-h-0 w-full max-w-(--container-composer) flex-1 flex-col gap-3 px-4 pt-6 pb-4 sm:px-6"
      data-search-scope=""
    >
      <header class="grid gap-1 px-2">
        <h2 class="text-title text-foreground">
          {() => text("panes.sessions.resumeAgent", { agent: agent() })}
        </h2>
        <Hint text={() => (all() ? text("panes.sessions.allDirectories") : props.cwd)}>
          {(hint) => (
            <p ref={hint.ref} class="truncate text-caption text-muted-foreground">
              {() => (all() ? text("panes.sessions.allDirectories") : props.cwd)}
            </p>
          )}
        </Hint>
      </header>
      <div class="flex flex-wrap items-center gap-2 px-2">
        <Input
          data-search-field=""
          class="min-w-48 flex-1"
          aria-label={text("panes.sessions.search")}
          placeholder={text("panes.sessions.searchPlaceholder")}
          value={query}
          onKeyDown={searchKey}
          onInput={(event) => query.set(event.currentTarget.value)}
        />
        <div class="flex shrink-0 gap-1">
          <Button
            variant="ghost"
            size="sm"
            aria-pressed={() => (all() ? "false" : "true")}
            class={() => (all() ? "" : "bg-interactive-selected")}
            onClick={() => all.set(false)}
          >
            {text("panes.sessions.thisDirectory")}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            aria-pressed={() => (all() ? "true" : "false")}
            class={() => (all() ? "bg-interactive-selected" : "")}
            onClick={() => all.set(true)}
          >
            {text("panes.sessions.allDirectories")}
          </Button>
        </div>
      </div>
      <Show when={error}>
        <Alert
          class="mx-2"
          action={
            <Show when={() => error()?.retry}>
              <Button variant="ghost" size="sm" onClick={() => void load(untrack(all))}>
                {text("general.action.retry")}
              </Button>
            </Show>
          }
        >
          {() => error()?.message}
        </Alert>
      </Show>
      <div class="min-h-0 overflow-y-auto" aria-busy={() => (loading() ? "true" : "false")}>
        <Show
          when={() => !loading() && rows().length > 0}
          fallback={
            <div
              role="status"
              class="grid justify-items-center gap-3 px-4 py-8 text-center text-muted-foreground"
            >
              {() =>
                loading() ? (
                  <DelayedSpinner label={text("panes.sessions.loading")} />
                ) : error()?.retry ? null : (
                  [
                    <History size={24} />,
                    <p>
                      {query().trim()
                        ? text("general.search.noResultsSentence")
                        : text("panes.sessions.empty")}
                    </p>,
                  ]
                )
              }
            </div>
          }
        >
          <ul>
            <For each={rows} keyBy={(row) => row.entry.item.threadId}>
              {(row) => {
                const session = () => row().entry.item;
                const updated = () => new Date(session().updatedAt);
                return (
                  <SearchRow
                    icon={<PaneKindIcon kind="agent" provider={props.provider} class="size-4" />}
                    texts={() => row().texts}
                    label={() => text("panes.sessions.resume", { name: sessionName(session()) })}
                    disabled={() => opening() !== null}
                    onPress={() => void open(untrack(session))}
                    trailing={
                      <span class="grid shrink-0 justify-items-end self-start text-caption text-muted-foreground tabular-nums">
                        {() =>
                          opening() === session().threadId ? (
                            <LoaderCircle class="size-4 animate-spin" />
                          ) : (
                            <Hint text={() => fullTimeFormat.format(updated())}>
                              {(hint) => (
                                <time ref={hint.ref} dateTime={() => updated().toISOString()}>
                                  {() =>
                                    session().openPaneId
                                      ? text("panes.sessions.openedAt", {
                                          when: when(updated(), today),
                                        })
                                      : when(updated(), today)
                                  }
                                </time>
                              )}
                            </Hint>
                          )
                        }
                      </span>
                    }
                  />
                );
              }}
            </For>
          </ul>
        </Show>
      </div>
    </section>
  );
}
