import { type Child, computed, For, type MaybeAccessor, read, Show, untrack } from "@stoa/view";
import { text } from "@/i18n/text";
import { mutationActivity } from "@/ui/app-context";
import { identityTitles } from "../components/identity";
import { leavingPanes, PaneRow } from "../components/workspace-tree";
import type { FocusTarget } from "../focus-target";
import type { Tab, Workspace } from "../generated/v3-server-message.schema";
import { agentLabels } from "../host-agents";
import type { Projection } from "../model";
import { tabTitle } from "../pane-titles";
import { workspaceFallbackTitle } from "../workspace-creation";
import { tabTreePanes, type WorkspaceTreePane } from "../workspace-tree";
import type { SidebarAttention } from "./sidebar-views";

/** A Pane in progress with the Tab and the Workspace it is in. */
interface ProgressPane {
  workspace: Workspace;
  tab: Tab;
  item: WorkspaceTreePane;
}

const sameIds = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id, index) => id === b[index]);

export function SidebarProgress(props: {
  surface: "rail" | "drawer";
  attention: SidebarAttention;
  projection: MaybeAccessor<Projection>;
  workspaceIds: MaybeAccessor<readonly string[]>;
  activeTabId: MaybeAccessor<string | null>;
  focusedPaneId: MaybeAccessor<string | null>;
  onSelectTarget: (workspaceId: string, target: Pick<FocusTarget, "tabId" | "paneId">) => void;
  onClosePane: (tab: Tab, paneId: string) => void;
}): Child {
  const titleFor = identityTitles();
  const labels = agentLabels();
  const activity = mutationActivity();
  const queue = computed(() => read(props.attention.progressPanes), { equals: sameIds });
  const leaving = leavingPanes(computed((): ReadonlySet<string> => new Set(queue())));
  const panes = computed(() => {
    const projection = read(props.projection);
    const found = new Map<string, ProgressPane>();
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
    <Show
      when={() => ids().length > 0}
      fallback={
        <p class="m-0 px-3 py-2 text-meta text-muted-foreground" role="status">
          {text("shell.attention.noProgress")}
        </p>
      }
    >
      <ul
        data-slot="sidebar-progress"
        data-tree-surface={props.surface}
        class="m-0 list-none p-0 [&_.tree-row]:text-foreground"
      >
        <For each={ids} keyBy={(id) => id}>
          {(id) => {
            const paneId = untrack(id);
            let last = untrack(panes).get(paneId) as ProgressPane;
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
                pending={() => activity.pending({ type: "tabClosePane", tabId: tab().id, paneId })}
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
    </Show>
  );
}
