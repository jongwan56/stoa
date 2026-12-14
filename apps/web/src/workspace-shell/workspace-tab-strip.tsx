import { type Child, computed, type MaybeAccessor, read, Show, untrack } from "@stoa/view";
import { text } from "@/i18n/text";
import { mutationActivity } from "@/ui/app-context";
import { revealHorizontalFocus } from "@/ui/horizontal-focus";
import { IconButton } from "@/ui/icon-button";
import { LoaderCircle, PanelRight, Plus, X } from "@/ui/icons";
import { attentionKind, tabAgentStatuses } from "../agent-status";
import { shortcutLabel, shortcutNames } from "../app-shortcuts";
import { AgentStatusCluster } from "../components/agent-status-indicator";
import { conversationEntryLabel, VoiceLiveMark } from "../components/conversation-panel";
import { IdentityLabel, identityTitles } from "../components/identity";
import { PaneCreateContextMenu, paneCreateMenuHint } from "../components/pane-split-menu";
import { SortableList } from "../components/sortable-list";
import { TabPaneIcons } from "../components/workspace-tree";
import type { Tab, Workspace } from "../generated/v3-server-message.schema";
import { cn } from "../lib/utils";
import type { Projection } from "../model";
import { tabLabel } from "../pane-titles";
import { tabTreePanes } from "../workspace-tree";
import { ItemTitleButton } from "./item-command-menu";
import type { PaneCreateTarget } from "./item-commands";
import { type TabDropTarget, tabTransfer } from "./tab-moves";
import { SidebarRevealButton } from "./workspace-sidebar";

const closeActionClass =
  "text-muted-foreground hover:bg-interactive-hover hover:text-foreground active:bg-interactive-pressed";

interface DesktopHeaderActions {
  compact: MaybeAccessor<boolean>;
  onRevealSidebar?: MaybeAccessor<(() => void) | undefined>;
  onRevealConversation?: MaybeAccessor<(() => void) | undefined>;
}

/** The same 44px header and corner controls, with or without a Tab strip. */
export function DesktopWorkspaceHeader(
  props: DesktopHeaderActions & {
    children?: Child;
    newTabDropTarget?: MaybeAccessor<boolean>;
  },
): Child {
  const reveal = computed(() => read(props.onRevealSidebar));
  const revealConversation = computed(() => read(props.onRevealConversation));
  const newTabTarget = () => read(props.newTabDropTarget ?? false);
  return (
    <header
      class="workspace-header relative isolate flex h-11 min-h-11 shrink-0 items-center gap-1 bg-background pr-2 keyboard-fold group-data-[sidebar-collapsed=true]/shell:pl-2"
      hidden={props.compact}
    >
      <div
        class={() =>
          cn(
            "workspace-header-drag-region absolute inset-0 z-0 transition-colors duration-fast ease-standard",
            newTabTarget() &&
              "bg-[color-mix(in_oklch,var(--primary)_10%,transparent)] outline-2 outline-offset-[-2px] outline-[color-mix(in_oklch,var(--primary)_58%,transparent)]",
          )
        }
        data-tauri-drag-region="deep"
        data-pane-new-tab-drop-zone={props.newTabDropTarget === undefined ? undefined : ""}
        data-pane-drop-target={() => (newTabTarget() ? "true" : undefined)}
        aria-hidden="true"
      />
      <Show when={reveal}>{(open) => <SidebarRevealButton onClick={() => untrack(open)()} />}</Show>
      {props.children}
      <Show when={revealConversation}>
        {(open) => (
          <IconButton
            label={conversationEntryLabel}
            tooltip
            size="icon-sm"
            class="conversation-toggle pointer-events-auto relative z-10 ml-auto flex-none"
            onClick={() => untrack(open)()}
          >
            <PanelRight />
            <VoiceLiveMark />
          </IconButton>
        )}
      </Show>
    </header>
  );
}

/** Sortable capsule Tabs and a new-Terminal action over the desktop header. A Tab dragged out of the
 * strip can be let go over another Workspace in the sidebar. */
export function WorkspaceTabStrip(
  props: DesktopHeaderActions & {
    workspace: MaybeAccessor<Workspace>;
    tab: MaybeAccessor<Tab>;
    tabIds: MaybeAccessor<readonly string[]>;
    projection: MaybeAccessor<Projection>;
    paneDrag: MaybeAccessor<{ hoverTabId: string | null; newTabTarget: boolean } | null>;
    onSelect: (tabId: string) => void;
    onReorder: (id: string, position: number) => void | Promise<void>;
    onMoveToWorkspace: (id: string, target: TabDropTarget) => void | Promise<void>;
    onCreate: (target?: PaneCreateTarget) => void;
    nativeBrowser?: MaybeAccessor<boolean>;
    onClose: (tab: Tab) => void;
  },
): Child {
  const activity = mutationActivity();
  const projection = () => read(props.projection);
  const tabIds = () => read(props.tabIds);
  const activeId = () => read(props.tab).id;
  const paneDrag = () => read(props.paneDrag);
  const newTabTarget = () => Boolean(paneDrag()?.newTabTarget);
  const busy = () => activity.busy(`workspace:${read(props.workspace).id}`);
  const transfer = tabTransfer(() => read(props.workspace).id, props.onMoveToWorkspace);
  return (
    <DesktopWorkspaceHeader
      compact={props.compact}
      onRevealSidebar={props.onRevealSidebar}
      onRevealConversation={props.onRevealConversation}
      newTabDropTarget={newTabTarget}
    >
      <div
        class="tab-strip focus-gutter pointer-events-none relative z-10 flex min-h-0 min-w-0 items-center gap-1 self-stretch overflow-hidden bg-transparent [--focus-gutter:4px]"
        hidden={props.compact}
      >
        <div
          onFocusIn={revealHorizontalFocus}
          class="tab-list focus-gutter flex min-w-0 items-center gap-1 self-stretch overflow-x-auto overflow-y-hidden [overscroll-behavior-x:contain]"
        >
          <div
            class="sr-only"
            role="tablist"
            aria-label={text("workspaces.tab.openTabs")}
            aria-owns={() =>
              tabIds()
                .map((id) => `tab-${id}`)
                .join(" ")
            }
          />
          <SortableList
            ids={tabIds}
            direction="horizontal"
            onReorder={props.onReorder}
            transfer={transfer}
            // The copy carried out to the sidebar floats over it.
            portalOverlay
            itemClassName={(id) =>
              cn(
                // The 36px row takes clicks; styles.css draws the 32px capsule inside it.
                "tab-item group pointer-events-auto relative isolate flex h-9 flex-none items-center text-muted-foreground transition-colors duration-standard ease-standard hover:duration-0",
                id === activeId() ? "active z-10 text-foreground" : "hover:text-foreground",
                paneDrag()?.hoverTabId === id && "pane-drop-hover text-foreground",
              )
            }
          >
            {(id, activator) => {
              const item = computed(() => projection().tabs[id]);
              return (
                <Show when={() => Boolean(item())}>
                  <TabItem
                    id={id}
                    item={() => item() as Tab}
                    projection={projection}
                    active={() => id === activeId()}
                    activator={activator}
                    onSelect={props.onSelect}
                    onClose={props.onClose}
                  />
                </Show>
              );
            }}
          </SortableList>
        </div>
        <PaneCreateContextMenu
          daemonId={() => read(props.workspace).daemonId}
          nativeBrowser={props.nativeBrowser}
          disabled={busy}
          onSelect={props.onCreate}
        >
          {(trigger) => (
            <IconButton
              {...trigger}
              label={shortcutNames.newTab}
              disabled={busy}
              shortcut={shortcutLabel("newTab")}
              tooltipDetail={paneCreateMenuHint}
              size="icon-sm"
              class="pointer-events-auto flex-none"
              onClick={() => props.onCreate()}
              aria-busy={busy}
            >
              {() => (busy() ? <LoaderCircle class="animate-spin" /> : <Plus />)}
            </IconButton>
          )}
        </PaneCreateContextMenu>
      </div>
    </DesktopWorkspaceHeader>
  );
}

function TabItem(props: {
  id: string;
  item: () => Tab;
  projection: () => Projection;
  active: () => boolean;
  activator: import("../components/sortable-list").SortableActivator;
  onSelect: (tabId: string) => void;
  onClose: (tab: Tab) => void;
}): Child {
  const { id } = props;
  const activity = mutationActivity();
  const closing = () => activity.pending({ type: "tabDelete", tabId: id });
  const statuses = () => tabAgentStatuses(props.item(), props.projection().agentStatuses);
  const hasStatuses = computed(() => statuses().length > 0);
  const panes = computed(() => tabTreePanes(props.item(), props.projection().agentStatuses));
  const waitingOnUser = computed(
    () => !props.active() && panes().some(({ agent }) => attentionKind(agent) === "question"),
  );
  const paneCount = () => Object.keys(props.item().panes).length;
  const fallback = tabLabel(props.item);
  const titleFor = identityTitles();
  const title = () => titleFor(id, fallback());
  return (
    <div
      class="navigation-action-row h-full min-w-36 max-w-[240px]"
      data-waiting-on-user={() => (waitingOnUser() ? "" : undefined)}
    >
      <ItemTitleButton
        item={() => ({ kind: "tab", tab: props.item() })}
        horizontal
        surface="tab-strip"
        variant="ghost"
        activator={props.activator}
        type="button"
        id={`tab-${id}`}
        role="tab"
        aria-selected={() => (props.active() ? "true" : "false")}
        aria-current={() => (props.active() ? "page" : undefined)}
        aria-controls={`tab-panel-${id}`}
        data-pane-tab-id={id}
        class="navigation-target h-full w-full min-w-0 touch-manipulation gap-0 rounded-md border-0 bg-transparent py-0 pr-0 pl-3 text-meta font-normal text-inherit hover:bg-transparent focus-visible:shadow-none active:bg-transparent"
        onClick={() => props.onSelect(id)}
      >
        <span class="navigation-content flex min-w-0 items-center">
          <TabPaneIcons
            item={() => ({ tab: props.item(), panes: panes() })}
            class="flex-none"
            monochrome={waitingOnUser}
          />
          <span class="ml-2 min-w-0 flex-1 truncate text-left">
            <IdentityLabel id={id} fallback={fallback} />
          </span>
          <span
            class={() =>
              cn(
                "grid min-w-0 transition-[grid-template-columns] duration-layout ease-emphasized",
                hasStatuses() ? "grid-cols-[1fr]" : "grid-cols-[0fr]",
              )
            }
          >
            <span class="flex min-w-0 overflow-hidden">
              <AgentStatusCluster statuses={statuses} />
            </span>
          </span>
        </span>
      </ItemTitleButton>
      <div class="tab-close-overlay navigation-actions inset-y-0.5 flex items-center rounded-r-md">
        <span class="navigation-action-slot">
          <IconButton
            label={() =>
              paneCount() > 1
                ? text("workspaces.tab.closeWithPanes", { title: title(), count: paneCount() })
                : text("workspaces.tab.close", { title: title() })
            }
            touch="reach"
            class={cn(closeActionClass, "size-6 rounded-md")}
            disabled={closing}
            aria-busy={closing}
            onClick={() => props.onClose(untrack(props.item))}
          >
            {() => (closing() ? <LoaderCircle class="animate-spin" /> : <X />)}
          </IconButton>
        </span>
      </div>
    </div>
  );
}
