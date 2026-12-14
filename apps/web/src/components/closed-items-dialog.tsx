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
import { locale, text as localized } from "@/i18n/text";
import { Alert } from "@/ui/alert";
import { Button } from "@/ui/button";
import { Hint } from "@/ui/hint";
import { IconButton } from "@/ui/icon-button";
import { Columns2, Columns3, Folder, History, LoaderCircle, RotateCcw } from "@/ui/icons";
import { Input } from "@/ui/input";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/ui/popover";
import { api, type ClosedItemSummary } from "../api";
import { shortcutLabel } from "../app-shortcuts";
import { agentLabels } from "../host-agents";
import { agentProviderLabel, paneKindNames } from "../pane-kind";
import { conversationSearch, PARTIAL_MATCHES } from "../search/conversation-search";
import { createSearch, type SearchEntry, type SearchField } from "../search/text-search";
import { AppDialog } from "./app-dialog";
import { dayLabel } from "./day-label";
import { type RowTexts, rowTexts, SearchRow, searchKey } from "./search-list";
import { PaneKindIcon } from "./workspace-tree";

const kindLabel = {
  workspace: localized("workspaces.kind.workspace"),
  tab: localized("workspaces.kind.tab"),
  pane: "Pane",
};

const title = localized("workspaces.closed.title");

type ClosedItemsProps = {
  open: MaybeAccessor<boolean>;
  onOpenChange: (open: boolean) => void;
  onRestore: (id: string) => Promise<void>;
};

/** The compact list of recently closed items, in a dialog. */
export function ClosedItemsDialog(props: ClosedItemsProps): Child {
  return (
    <AppDialog
      open={props.open}
      onOpenChange={props.onOpenChange}
      title={title}
      class="flex max-h-[85dvh] flex-col sm:max-w-xl"
    >
      {/* Rows fill 8px past the text column, which stays under the title. */}
      <div class="-mx-2 flex min-h-0 flex-col gap-2" data-search-scope="">
        <ClosedItemsList
          open={props.open}
          onClose={() => props.onOpenChange(false)}
          onRestore={props.onRestore}
        />
      </div>
    </AppDialog>
  );
}

/** The desktop rail's list of recently closed items, anchored under its header button. */
export function ClosedItemsPopover(props: ClosedItemsProps): Child {
  return (
    <Popover open={props.open} onOpenChange={(open) => props.onOpenChange(open)}>
      <Hint
        text={() =>
          localized("workspaces.closed.hint", { title, shortcut: shortcutLabel("reopenClosed") })
        }
      >
        {(hint) => (
          <PopoverTrigger>
            {(trigger) => (
              <IconButton
                label={title}
                size="icon-sm"
                {...trigger}
                ref={(element) => {
                  trigger.ref(element);
                  hint.ref(element);
                }}
              >
                <History />
              </IconButton>
            )}
          </PopoverTrigger>
        )}
      </Hint>
      <PopoverContent
        sideOffset={6}
        class="w-[min(26rem,calc(100vw-2rem))] max-h-[min(36rem,var(--available-height))]"
      >
        <div class="px-4 pt-4 pb-3">
          <PopoverTitle>{title}</PopoverTitle>
        </div>
        <div class="flex min-h-0 flex-1 flex-col gap-2 px-2 pb-2" data-search-scope="">
          <ClosedItemsList
            open={props.open}
            onClose={() => props.onOpenChange(false)}
            onRestore={props.onRestore}
          />
        </div>
      </PopoverContent>
    </Popover>
  );
}

const timeFormat = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" });
const shortDayFormat = new Intl.DateTimeFormat(locale, { month: "long", day: "numeric" });
const olderShortDayFormat = new Intl.DateTimeFormat(locale, { dateStyle: "medium" });
const fullTimeFormat = new Intl.DateTimeFormat(locale, { dateStyle: "long", timeStyle: "short" });

/** When an item was closed, for a row outside a day heading: the time today, else the date. */
function shortWhen(date: Date, today: Date) {
  if (dayLabel(date, today) === localized("general.day.today")) return timeFormat.format(date);
  return (date.getFullYear() === today.getFullYear() ? shortDayFormat : olderShortDayFormat).format(
    date,
  );
}

/**
 * A closed item as the search reads it: its name, where it was, its description, the Tabs and
 * Panes it held with theirs, and its kind, agent and paths.
 */
export function closedEntry(
  item: ClosedItemSummary,
  showHost: boolean,
  labels: ReadonlyMap<string, string>,
  conversation: readonly string[] = [],
): SearchEntry<ClosedItemSummary> {
  const text = (role: SearchField["role"]) => (value: string) => ({ role, text: value });
  const kinds = [
    kindLabel[item.kind],
    item.pane ? paneKindNames[item.pane.kind] : "",
    item.pane?.provider ? agentProviderLabel(item.pane.provider, labels) : "",
  ];
  const seen = new Set([item.name]);
  const fresh = (value: string | null | undefined): value is string => {
    const trimmed = value?.trim();
    if (!trimmed || seen.has(trimmed)) return false;
    seen.add(trimmed);
    return true;
  };
  return {
    item,
    fields: [
      { role: "title", text: item.name },
      { role: "place", text: closedItemPlace(item, showHost) },
      ...item.parts
        .map((part) => part.name)
        .filter(fresh)
        .map(text("alias")),
      ...[item.description, ...item.parts.map((part) => part.description)]
        .filter(fresh)
        .map(text("summary")),
      ...[...kinds, ...item.paths].filter(fresh).map(text("detail")),
      ...conversation.map(text("content")),
    ],
  };
}

/** Where a closed item was, and how much it held when that is more than one Pane. */
export function closedItemPlace(item: ClosedItemSummary, showHost: boolean) {
  const panes =
    item.paneCount > 1 ? localized("workspaces.count.panes", { count: item.paneCount }) : "";
  const parts =
    item.kind === "workspace"
      ? [kindLabel.workspace, localized("workspaces.count.tabs", { count: item.tabCount }), panes]
      : item.kind === "tab"
        ? [item.workspaceName, panes]
        : [[item.workspaceName, item.tabName].filter(Boolean).join(" › ")];
  if (showHost) parts.push(item.hostName ?? "");
  return parts.filter(Boolean).join(" · ");
}

/** What an item is: the mark of its Pane, a split Tab's columns or a Workspace's folder. */
function ItemIcon(props: { item: ClosedItemSummary }): Child {
  const { kind, pane, paneCount } = props.item;
  if (kind === "workspace") return <Folder class="size-4" />;
  if (pane) return <PaneKindIcon kind={pane.kind} provider={pane.provider ?? ""} class="size-4" />;
  return paneCount > 2 ? <Columns3 class="size-4" /> : <Columns2 class="size-4" />;
}

function ClosedItemsList(props: {
  open: MaybeAccessor<boolean>;
  onClose: () => void;
  onRestore: (id: string) => Promise<void>;
}): Child {
  let generation = 0;
  const items = signal<ClosedItemSummary[]>([]);
  const loading = signal(false);
  /** Why the list did not load, or why an item did not restore. */
  const error = signal<{ message: string; retry: boolean } | null>(null);
  const restoring = signal<string | null>(null);
  const query = signal("");
  const visibleCount = signal(50);
  async function refresh() {
    const current = ++generation;
    loading.set(true);
    error.set(null);
    try {
      const list = await api.closedItems();
      if (current === generation) items.set(list);
    } catch (reason) {
      if (current === generation)
        error.set({
          message:
            reason instanceof Error ? reason.message : localized("workspaces.closed.loadFailed"),
          retry: true,
        });
    } finally {
      if (current === generation) loading.set(false);
    }
  }
  effect(() => {
    if (!read(props.open)) return;
    untrack(() => {
      query.set("");
      visibleCount.set(50);
      void refresh();
    });
    onCleanup(() => {
      generation += 1;
    });
  });
  // A Host is named only where the list spans more than one.
  const showHost = computed(() => new Set(items().map((item) => item.hostName)).size > 1);
  const labels = agentLabels();
  // Stretches of the closed sessions' conversations their Hosts found the query's words in.
  const conversations = conversationSearch(query, async (wanted) =>
    (await api.closedItemSearch(wanted)).items.map((item) => [item.id, item.excerpts] as const),
  );
  const entries = computed(() =>
    items().map((item) => closedEntry(item, showHost(), labels(), conversations().get(item.id))),
  );
  const search = computed(() => createSearch(entries()));
  const searching = computed(() => query().trim() !== "");
  /** The listed items: all of them newest first, or what the query finds, best first. */
  const found = computed((): Listed[] => {
    if (!searching())
      return entries().map((entry) => ({
        item: entry.item,
        texts: rowTexts(entry),
        partial: false,
      }));
    const byId = new Map(entries().map((entry) => [entry.item.id, entry]));
    return search()(query()).flatMap((hit) => {
      const entry = byId.get(hit.item.id);
      return entry
        ? [{ item: hit.item, texts: rowTexts(entry, hit), partial: hit.missing > 0 }]
        : [];
    });
  });
  /**
   * The shown items: under the local day they were closed on, or ranked, those holding every word
   * of the query before those holding some.
   */
  const groups = computed((): Group[] => {
    const shown = found().slice(0, visibleCount());
    if (searching())
      return [
        { label: "", dated: true, rows: shown.filter((row) => !row.partial) },
        { label: PARTIAL_MATCHES, dated: true, rows: shown.filter((row) => row.partial) },
      ].filter((group) => group.rows.length > 0);
    const today = new Date();
    const days: Group[] = [];
    for (const row of shown) {
      const label = dayLabel(new Date(row.item.closedAt), today);
      const last = days.at(-1);
      if (last?.label === label) last.rows.push(row);
      else days.push({ label, dated: false, rows: [row] });
    }
    return days;
  });
  async function restore(item: ClosedItemSummary) {
    restoring.set(item.id);
    error.set(null);
    try {
      await props.onRestore(item.id);
      items.update((current) => current.filter((entry) => entry.id !== item.id));
      props.onClose();
    } catch (reason) {
      error.set({
        message:
          reason instanceof Error ? reason.message : localized("workspaces.closed.restoreFailed"),
        retry: false,
      });
    } finally {
      restoring.set(null);
    }
  }
  return [
    <div class="px-2">
      <Input
        data-search-field=""
        aria-label={localized("workspaces.closed.search")}
        placeholder={localized("workspaces.closed.searchPlaceholder")}
        value={query}
        onKeyDown={searchKey}
        onInput={(event) => {
          query.set(event.currentTarget.value);
          visibleCount.set(50);
        }}
      />
    </div>,
    <Show when={error}>
      <Alert
        class="mx-2"
        action={
          <Show when={() => error()?.retry}>
            <Button variant="ghost" size="sm" onClick={() => void refresh()}>
              {localized("general.action.retry")}
            </Button>
          </Show>
        }
      >
        {() => error()?.message}
      </Alert>
    </Show>,
    <div class="min-h-0 overflow-y-auto" aria-busy={() => (loading() ? "true" : "false")}>
      <Show
        when={() => !error()?.retry && found().length === 0}
        fallback={
          <For each={groups} keyBy={(group) => group.label}>
            {(group) => (
              <section>
                {() =>
                  group().label ? (
                    <h3 class="px-2 pt-3 pb-1 text-caption font-medium text-muted-foreground">
                      {group().label}
                    </h3>
                  ) : null
                }
                <ul>
                  <For each={() => group().rows} keyBy={(row) => row.item.id}>
                    {(row) => (
                      <ClosedItemRow
                        row={row}
                        dated={() => group().dated}
                        restoring={() => restoring() === row().item.id}
                        disabled={() => restoring() !== null || loading()}
                        onRestore={() => void restore(untrack(row).item)}
                      />
                    )}
                  </For>
                </ul>
              </section>
            )}
          </For>
        }
      >
        <div
          role="status"
          class="grid justify-items-center gap-3 px-4 py-8 text-center text-muted-foreground"
        >
          {() =>
            loading() ? (
              <LoaderCircle size={24} class="animate-spin" />
            ) : (
              [
                <History size={24} />,
                <p>
                  {query()
                    ? localized("general.search.noResultsSentence")
                    : localized("workspaces.closed.empty")}
                </p>,
              ]
            )
          }
        </div>
      </Show>
      <Show when={() => found().length > visibleCount()}>
        <Button
          variant="ghost"
          class="mt-2 min-h-11 w-full"
          onClick={() => visibleCount.update((count) => count + 50)}
        >
          {localized("workspaces.closed.showMore")}
        </Button>
      </Show>
    </div>,
  ];
}

/** A closed item with the texts its row shows. */
interface Listed {
  item: ClosedItemSummary;
  texts: RowTexts;
  /** Whether a search found only some of its words in the item. */
  partial: boolean;
}

/** Rows under one heading: a day, or the results holding only some of the query's words. */
interface Group {
  label: string;
  /** Whether the rows stand outside a day heading and so say their day themselves. */
  dated: boolean;
  rows: Listed[];
}

/** One closed item: pressing the row reopens it. */
function ClosedItemRow(props: {
  row: () => Listed;
  /** Whether the row stands outside a day heading and so says its day itself. */
  dated: () => boolean;
  restoring: () => boolean;
  disabled: () => boolean;
  onRestore: () => void;
}): Child {
  const item = () => props.row().item;
  const closedAt = () => new Date(item().closedAt);
  return (
    <SearchRow
      icon={() => <ItemIcon item={item()} />}
      texts={() => props.row().texts}
      label={() => localized("workspaces.closed.restore", { name: item().name })}
      disabled={props.disabled}
      onPress={props.onRestore}
      trailing={
        <span class="relative grid shrink-0 justify-items-end self-start text-caption text-muted-foreground tabular-nums">
          <Hint text={() => fullTimeFormat.format(closedAt())}>
            {(hint) => (
              <time
                ref={hint.ref}
                dateTime={() => item().closedAt}
                class={() =>
                  props.restoring()
                    ? "invisible"
                    : "transition-opacity duration-fast group-hover/row:opacity-0 group-focus-visible/row:opacity-0"
                }
              >
                {() =>
                  props.dated() ? shortWhen(closedAt(), new Date()) : timeFormat.format(closedAt())
                }
              </time>
            )}
          </Hint>
          <span class="pointer-events-none absolute inset-y-0 right-0 grid place-items-center">
            {() =>
              props.restoring() ? (
                <LoaderCircle class="size-4 animate-spin" />
              ) : (
                <RotateCcw class="size-4 opacity-0 transition-opacity duration-fast group-hover/row:opacity-100 group-focus-visible/row:opacity-100" />
              )
            }
          </span>
        </span>
      }
    />
  );
}
