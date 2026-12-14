/**
 * The sidebar's search over what is open: a field above the Workspace list and, while it holds a
 * query, the Workspaces, Tabs and Panes the query finds in place of the tree.
 */
import {
  type Child,
  computed,
  For,
  type MaybeAccessor,
  read,
  type Signal,
  signal,
  untrack,
} from "@stoa/view";
import { text } from "@/i18n/text";
import { IconButton } from "@/ui/icon-button";
import { Columns2, Columns3, Folder, Search, X } from "@/ui/icons";
import { Input } from "@/ui/input";
import { api } from "../api";
import { identities, identityTitles } from "../components/identity";
import { rowTexts, SearchRow, searchKey } from "../components/search-list";
import { PaneKindIcon } from "../components/workspace-tree";
import type { FocusTarget } from "../focus-target";
import type { Workspace } from "../generated/v3-server-message.schema";
import { agentLabels } from "../host-agents";
import { cn } from "../lib/utils";
import type { Projection } from "../model";
import { splitIconKey } from "../pane-kind";
import { paneFallback, tabTitle, terminalDirectories } from "../pane-titles";
import { conversationSearch, PARTIAL_MATCHES } from "../search/conversation-search";
import { type OpenItem, openEntries } from "../search/open-items";
import { createSearch } from "../search/text-search";
import type { TerminalCommands } from "../workspace-tree";

/** The query a sidebar's field and results share. */
export function sidebarSearchQuery(): Signal<string> {
  return signal("");
}

/** The field that searches the open Workspaces, Tabs and Panes. */
export function SidebarSearchField(props: { query: Signal<string>; drawer?: boolean }): Child {
  const { query } = props;
  let field: HTMLInputElement | undefined;
  return (
    <div class="@container relative grid grid-cols-[minmax(0,1fr)_auto] items-center">
      <Search class="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
      <Input
        ref={(element) => {
          field = element;
        }}
        type="search"
        data-search-field=""
        aria-label={text("shell.sidebar.searchOpen")}
        placeholder={text("general.search.placeholder")}
        class={cn(
          "col-start-1 row-start-1 w-[100cqw] pr-[max(var(--spacing-8),calc(100cqw_-_100%_+_var(--spacing-1)))] pl-8 [&::-webkit-search-cancel-button]:hidden",
          props.drawer && "h-11",
        )}
        value={query}
        onInput={(event) => query.set(event.currentTarget.value)}
        onKeyDown={(event) => {
          searchKey(event);
          if (event.key !== "Escape" || event.isComposing) return;
          // Escape empties the field first, then leaves it.
          if (query.peek()) query.set("");
          else event.currentTarget.blur();
          event.stopPropagation();
        }}
      />
      {() =>
        query() ? (
          // The button supplies the end track's width. The field sets the row's height.
          <div class="relative col-start-2 row-start-1 flex h-0 items-center pr-1">
            <IconButton
              label={text("general.search.clear")}
              touch="reach"
              class={props.drawer ? "size-9" : "size-6"}
              onClick={() => {
                query.set("");
                field?.focus();
              }}
            >
              <X />
            </IconButton>
          </div>
        ) : null
      }
    </div>
  );
}

function ItemIcon(props: { item: OpenItem }): Child {
  const { item } = props;
  if (item.kind === "workspace") return <Folder class="size-4" />;
  if (item.icon) {
    const [kind, provider] = splitIconKey(item.icon);
    // The sidebar draws agent marks in the row's ink, as its tree does.
    return <PaneKindIcon kind={kind} provider={provider} class="size-4" monochrome />;
  }
  return (item.panes ?? 0) > 2 ? <Columns3 class="size-4" /> : <Columns2 class="size-4" />;
}

/** The open Workspaces, Tabs and Panes the query finds, best first; pressing one opens it. */
export function SidebarSearchResults(props: {
  query: Signal<string>;
  projection: MaybeAccessor<Projection>;
  workspaceIds: MaybeAccessor<readonly string[]>;
  activeTabId: MaybeAccessor<string | null>;
  focusedPaneId: MaybeAccessor<string | null>;
  terminalCommands: MaybeAccessor<TerminalCommands>;
  onSelectWorkspace: (id: string) => void;
  onSelectTarget: (workspaceId: string, target: Pick<FocusTarget, "tabId" | "paneId">) => void;
}): Child {
  const store = identities();
  const titleFor = identityTitles();
  const labels = agentLabels();
  const workspaces = computed(() => {
    const projection = read(props.projection);
    return read(props.workspaceIds).flatMap((id): Workspace[] => {
      const workspace = projection.workspaces[id];
      return workspace ? [workspace] : [];
    });
  });
  const daemonIds = computed(
    () => [...new Set(workspaces().map((workspace) => workspace.daemonId))],
    { equals: (a, b) => a.length === b.length && a.every((id, index) => id === b[index]) },
  );
  const conversations = conversationSearch(
    props.query,
    async (query) => {
      const answers = await Promise.all(
        untrack(daemonIds).map((id) => api.agentSearch(id, query).catch(() => ({ panes: [] }))),
      );
      return answers.flatMap((answer) =>
        answer.panes.map((pane) => [pane.paneId, pane.excerpts] as const),
      );
    },
    () => daemonIds().length > 0,
  );
  const entries = computed(() => {
    const projection = read(props.projection);
    return openEntries({
      workspaces: workspaces(),
      tabs: projection.tabs,
      identities: store.values(),
      labels: labels(),
      paneFallback: (pane) => paneFallback(pane, labels()),
      tabTitle: (tab) => tabTitle(tab, titleFor, labels()),
      directories: terminalDirectories(),
      commands: read(props.terminalCommands),
      conversations: conversations(),
    });
  });
  const search = computed(() => createSearch(entries()));
  const rows = computed(() => {
    const byKey = new Map(entries().map((entry) => [entry.item.key, entry]));
    return search()(props.query()).flatMap((hit) => {
      const entry = byKey.get(hit.item.key);
      return entry
        ? [{ item: hit.item, texts: rowTexts(entry, hit), partial: hit.missing > 0 }]
        : [];
    });
  });
  const full = computed(() => rows().filter((row) => !row.partial));
  const partial = computed(() => rows().filter((row) => row.partial));
  // A Tab with one Pane is itself the open Pane; a split Tab hands the mark to its Pane.
  const current = (item: OpenItem) =>
    item.kind === "pane"
      ? item.paneId === read(props.focusedPaneId)
      : item.kind === "tab" && !item.panes && item.tabId === read(props.activeTabId);
  const open = (item: OpenItem) => {
    if (item.kind === "workspace") props.onSelectWorkspace(item.workspaceId);
    else if (item.tabId)
      props.onSelectTarget(item.workspaceId, { tabId: item.tabId, paneId: item.paneId });
    props.query.set("");
  };
  const list = (label: string, listed: typeof rows) => (
    <ul aria-label={label}>
      <For each={listed} keyBy={(row) => row.item.key}>
        {(row) => (
          <SearchRow
            icon={() => <ItemIcon item={row().item} />}
            texts={() => row().texts}
            label={() => text("general.action.openItem", { name: row().texts.title.text })}
            current={() => current(row().item)}
            onPress={() => open(row().item)}
          />
        )}
      </For>
    </ul>
  );
  return [
    () =>
      rows().length === 0 ? (
        <p class="m-0 px-3 py-2 text-meta text-muted-foreground" role="status">
          {text("general.search.noResults")}
        </p>
      ) : null,
    () => (full().length > 0 ? list(text("general.search.results"), full) : null),
    () =>
      partial().length > 0
        ? [
            <h3 class="px-2 pt-3 pb-1 text-caption font-medium text-muted-foreground">
              {PARTIAL_MATCHES}
            </h3>,
            list(PARTIAL_MATCHES, partial),
          ]
        : null,
  ];
}
