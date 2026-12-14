/**
 * The sidebar's unread section: the Panes that need the user now, pending questions and unread
 * results, listed above the Workspace tree in the order Next attention walks them. It is there
 * only while there is such a Pane.
 */
import {
  type Child,
  computed,
  For,
  type MaybeAccessor,
  onCleanup,
  read,
  Show,
  untrack,
} from "@stoa/view";
import { text } from "@/i18n/text";
import { mutationActivity } from "@/ui/app-context";
import { IconButton } from "@/ui/icon-button";
import { ArrowRight } from "@/ui/icons";
import { shortcutLabel, shortcutNames } from "../app-shortcuts";
import { identityTitles } from "../components/identity";
import { leavingPanes, PaneRow } from "../components/workspace-tree";
import type { FocusTarget } from "../focus-target";
import type { Tab, Workspace } from "../generated/v3-server-message.schema";
import { agentLabels } from "../host-agents";
import { cn } from "../lib/utils";
import type { Projection } from "../model";
import { tabTitle } from "../pane-titles";
import { workspaceFallbackTitle } from "../workspace-creation";
import { tabTreePanes, type WorkspaceTreePane } from "../workspace-tree";
import { trackScrollEdges } from "./scroll-edges";
import type { SidebarAttention } from "./sidebar-attention-filter";

/** An unread Pane with the Tab and the Workspace it is in. */
interface UnreadPane {
  workspace: Workspace;
  tab: Tab;
  item: WorkspaceTreePane;
}

const sameIds = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id, index) => id === b[index]);

export function SidebarUnread(props: {
  surface: "rail" | "drawer";
  attention: SidebarAttention;
  projection: MaybeAccessor<Projection>;
  workspaceIds: MaybeAccessor<readonly string[]>;
  activeTabId: MaybeAccessor<string | null>;
  focusedPaneId: MaybeAccessor<string | null>;
  onSelectTarget: (workspaceId: string, target: Pick<FocusTarget, "tabId" | "paneId">) => void;
  onClosePane: (tab: Tab, paneId: string) => void;
}): Child {
  const drawer = props.surface === "drawer";
  const titleFor = identityTitles();
  const labels = agentLabels();
  const activity = mutationActivity();
  const queue = computed(() => read(props.attention.unreadQueue), { equals: sameIds });
  const leaving = leavingPanes(computed((): ReadonlySet<string> => new Set(queue())));
  const panes = computed(() => {
    const projection = read(props.projection);
    const found = new Map<string, UnreadPane>();
    for (const id of read(props.workspaceIds)) {
      const workspace = projection.workspaces[id];
      for (const tabId of workspace?.tabIds ?? []) {
        const tab = projection.tabs[tabId];
        if (!workspace || !tab) continue;
        for (const item of tabTreePanes(tab, projection.agentStatuses))
          found.set(item.pane.id, { workspace, tab, item });
      }
    }
    return found;
  });
  // A row that leaves the queue folds away where it was, so the rows still listed keep the order
  // they had until it is gone.
  let listed: readonly string[] = [];
  const ids = computed(
    () => {
      const current = queue();
      const away = leaving();
      const known = panes();
      const kept = away.size > 0 ? listed.filter((id) => away.has(id) || current.includes(id)) : [];
      listed = [...kept, ...current.filter((id) => !kept.includes(id))].filter((id) =>
        known.has(id),
      );
      return listed;
    },
    { equals: sameIds },
  );
  return (
    <Show when={() => ids().length > 0}>
      <section
        data-slot="sidebar-unread"
        class={drawer ? undefined : "px-2 pt-1"}
        aria-label={() => text("shell.attention.unreadCount", { count: queue().length })}
      >
        <div
          class={cn(
            "flex items-center gap-1",
            drawer ? "h-12 pl-2" : "h-8 pr-1 pl-2 pointer-coarse:pr-0",
          )}
        >
          <span class="text-meta font-semibold text-muted-foreground" aria-hidden="true">
            {text("shell.attention.unread")}
          </span>
          <span class="text-meta font-semibold tabular-nums text-link" aria-hidden="true">
            {() => queue().length}
          </span>
          <Show when={props.attention.hasNext}>
            <span
              class={cn(
                "ml-auto flex flex-none justify-center",
                drawer ? "drawer-end-slot min-w-9" : "pointer-coarse:min-w-(--size-touch-target)",
              )}
            >
              <IconButton
                label={shortcutNames.nextAttention}
                shortcut={shortcutLabel("nextAttention")}
                touch="reach"
                class="size-6 text-muted-foreground"
                onClick={props.attention.onNext}
              >
                <ArrowRight />
              </IconButton>
            </span>
          </Show>
        </div>
        <ul
          ref={(element) => {
            const stop = drawer ? undefined : trackScrollEdges(element);
            if (stop) onCleanup(stop);
          }}
          // The row height the rail's cap counts in is the surface's own.
          data-tree-surface={props.surface}
          class={cn(
            "m-0 list-none p-0 [&_.tree-row]:text-foreground",
            !drawer && "scroll-edges max-h-[calc(var(--tree-row-height)*5.5)] overflow-y-auto",
          )}
        >
          <For each={ids} keyBy={(id) => id}>
            {(id) => {
              const paneId = untrack(id);
              let last = untrack(panes).get(paneId) as UnreadPane;
              const pane = computed(() => {
                last = panes().get(paneId) ?? last;
                return last;
              });
              const tab = () => pane().tab;
              const workspaceTitle = () =>
                titleFor(pane().workspace.id, workspaceFallbackTitle(pane().workspace.name));
              return (
                <PaneRow
                  surface={props.surface}
                  tab={tab}
                  workspaceTitle={workspaceTitle}
                  tabTitle={() => tabTitle(tab(), titleFor, labels())}
                  item={() => pane().item}
                  place={workspaceTitle}
                  folding={() => leaving().has(paneId)}
                  openTab={() => tab().id === read(props.activeTabId)}
                  focused={() => paneId === read(props.focusedPaneId)}
                  pending={() =>
                    activity.pending({ type: "tabClosePane", tabId: tab().id, paneId })
                  }
                  onSelect={() =>
                    props.onSelectTarget(untrack(pane).workspace.id, {
                      tabId: untrack(tab).id,
                      paneId,
                    })
                  }
                  onClose={() => props.onClosePane(untrack(tab), paneId)}
                />
              );
            }}
          </For>
        </ul>
      </section>
    </Show>
  );
}
