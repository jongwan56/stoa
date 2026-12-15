import { type Child, computed, effect, type MaybeAccessor, onCleanup, read } from "@stoa/view";
import { text } from "@/i18n/text";
import { mutationActivity } from "@/ui/app-context";
import { drawerHeaderActionClass } from "@/ui/drawer";
import { IconButton } from "@/ui/icon-button";
import {
  Clock,
  FolderPlus,
  History,
  LoaderCircle,
  PanelLeft,
  PanelLeftClose,
  Settings as SettingsIcon,
} from "@/ui/icons";
import { shortcutLabel, shortcutNames } from "../app-shortcuts";
import { ClosedItemsPopover } from "../components/closed-items-dialog";
import { hostJobsIndicator } from "../components/host-jobs-dialog";
import { NavigationHistoryControls } from "../components/navigation-history-controls";
import { type StoaUpdate, StoaUpdateButton } from "../components/stoa-update";
import { WorkspaceTree } from "../components/workspace-tree";
import type { FocusTarget } from "../focus-target";
import type { HostJobsSummary, Tab, Workspace } from "../generated/v3-server-message.schema";
import { cn } from "../lib/utils";
import type { Projection } from "../model";
import type { HistoryDestination } from "../navigation-history";
import type { TerminalCommands } from "../workspace-tree";
import { type DaemonSelection, DaemonSwitcher } from "./daemon-switcher";
import { trackScrollEdges } from "./scroll-edges";
import { SidebarProgress } from "./sidebar-progress";
import { SidebarSearchField, SidebarSearchResults, sidebarSearchQuery } from "./sidebar-search";
import { type SidebarAttention, SidebarViews, showingProgress } from "./sidebar-views";

/** Where the window's history steps go: the locations Back and Forward open, and the step. */
export interface NavigationHistoryState {
  back: MaybeAccessor<HistoryDestination | undefined>;
  forward: MaybeAccessor<HistoryDestination | undefined>;
  go: (direction: -1 | 1) => void;
}

/** Tracks the list's scroll edges for as long as it is shown. */
function scrollEdges(element: HTMLElement) {
  // Switching from a long tree must not put the highest-priority Panes above the viewport.
  effect(() => {
    showingProgress();
    element.scrollTop = 0;
  });
  const stop = trackScrollEdges(element);
  if (typeof stop === "function") onCleanup(stop);
}

/**
 * The desktop rail: the header row with the rail's actions and history, the view switch and
 * selected list, and the Daemon switcher.
 */
export function WorkspaceSidebar(props: {
  settingsOpen: MaybeAccessor<boolean>;
  compact: MaybeAccessor<boolean>;
  /** Hidden by the user: its column is collapsed, and it stays mounted but out of reach. */
  hidden: MaybeAccessor<boolean>;
  onHide: () => void;
  history: NavigationHistoryState;
  titleForLocation: (location: HistoryDestination) => string;
  projection: MaybeAccessor<Projection>;
  workspaceIds: MaybeAccessor<readonly string[]>;
  attention: SidebarAttention;
  activeWorkspaceId: MaybeAccessor<string | null>;
  activeTabId: MaybeAccessor<string | null>;
  focusedPaneId: MaybeAccessor<string | null>;
  terminalCommands: MaybeAccessor<TerminalCommands>;
  update: MaybeAccessor<StoaUpdate | null>;
  daemonSelection: DaemonSelection;
  /** The recently closed list that opens under its header button. */
  closedItems: {
    open: MaybeAccessor<boolean>;
    onOpenChange: (open: boolean) => void;
    onRestore: (id: string) => Promise<void>;
  };
  onCreate: () => void;
  onSelect: (id: string) => void;
  onSelectTarget: (workspaceId: string, target: Pick<FocusTarget, "tabId" | "paneId">) => void;
  onReorder: (id: string, position: number) => void | Promise<void>;
  onClose: (workspace: Workspace) => void;
  onCloseTab: (tab: Tab) => void;
  onClosePane: (tab: Tab, paneId: string) => void;
  hostJobsSummary?: MaybeAccessor<HostJobsSummary | undefined>;
  onOpenJobs?: () => void;
  onSettings: () => void;
}): Child {
  const activity = mutationActivity();
  const creating = () => activity.busy("workspaceIndex");
  const projection = () => read(props.projection);
  const away = () => read(props.settingsOpen) || read(props.hidden);
  const settingsOpen = () => read(props.settingsOpen);
  const query = sidebarSearchQuery();
  // Computed, so that typing keeps the results it already shows instead of drawing them anew.
  const searching = computed(() => query().trim() !== "");
  return (
    <aside
      data-search-scope=""
      class={() =>
        cn(
          "workspace-sidebar @container/sidebar relative flex min-w-0 flex-col overflow-hidden bg-background group-data-[compact=true]/shell:hidden",
          // A collapsing column keeps the rail at full width; the work area slides over it.
          "w-[var(--sidebar-docked-width)] transition-[visibility] duration-layout",
          away() && "invisible pointer-events-none",
        )
      }
      aria-label={text("shell.sidebar.workspaces")}
      aria-hidden={() => (away() ? "true" : "false")}
      inert={() => away() || undefined}
    >
      <div
        // 28px actions fit beside the macOS traffic lights at the rail's 240px minimum.
        class="sidebar-brand flex h-11 items-center gap-0 pr-2 pl-2"
        data-tauri-drag-region="deep"
      >
        {() =>
          read(props.compact) ? null : (
            <>
              <IconButton
                label={text("shell.sidebar.hide")}
                size="icon-sm"
                tooltip
                onClick={props.onHide}
              >
                <PanelLeftClose />
              </IconButton>
              <div class="ml-auto flex flex-none items-center gap-0">
                <ClosedItemsPopover
                  open={() => read(props.closedItems.open)}
                  onOpenChange={(open) => props.closedItems.onOpenChange(open)}
                  onRestore={(id) => props.closedItems.onRestore(id)}
                />
                <IconButton
                  label={shortcutNames.newWorkspace}
                  size="icon-sm"
                  shortcut={shortcutLabel("newWorkspace")}
                  onClick={props.onCreate}
                  disabled={() => !read(props.daemonSelection.daemon) || creating()}
                  aria-busy={creating}
                >
                  {() => (creating() ? <LoaderCircle class="animate-spin" /> : <FolderPlus />)}
                </IconButton>
                <NavigationHistoryControls
                  back={props.history.back}
                  forward={props.history.forward}
                  go={props.history.go}
                  titleForLocation={props.titleForLocation}
                />
              </div>
            </>
          )
        }
      </div>
      <div class="px-2 pt-1">
        <SidebarSearchField query={query} />
      </div>
      {/* The lists stay mounted under a search, so their rows keep their state. */}
      <div class={() => cn("px-2 pt-1", searching() && "hidden")}>
        <SidebarViews {...props.attention} />
      </div>
      <nav
        aria-label={() =>
          showingProgress() ? text("shell.attention.progress") : text("shell.sidebar.workspaces")
        }
        ref={scrollEdges}
        class={() =>
          cn(
            "workspace-list scroll-edges flex-1 overflow-y-auto px-2 pt-1 pb-3",
            searching() && "hidden",
          )
        }
      >
        {() =>
          showingProgress() ? (
            <SidebarProgress
              surface="rail"
              attention={props.attention}
              projection={projection}
              workspaceIds={props.workspaceIds}
              activeTabId={props.activeTabId}
              focusedPaneId={props.focusedPaneId}
              onSelectTarget={props.onSelectTarget}
              onClosePane={props.onClosePane}
            />
          ) : (
            <WorkspaceTree
              surface="rail"
              projection={projection}
              workspaceIds={props.workspaceIds}
              activeWorkspaceId={props.activeWorkspaceId}
              activeTabId={props.activeTabId}
              focusedPaneId={props.focusedPaneId}
              terminalCommands={props.terminalCommands}
              onSelectWorkspace={props.onSelect}
              onSelectTarget={props.onSelectTarget}
              onReorder={props.onReorder}
              onClose={props.onClose}
              onCloseTab={props.onCloseTab}
              onClosePane={props.onClosePane}
            />
          )
        }
      </nav>
      {() =>
        searching() ? (
          <div class="flex-1 overflow-y-auto px-2 pt-2 pb-3">
            <SidebarSearchResults
              query={query}
              projection={projection}
              workspaceIds={props.workspaceIds}
              activeTabId={props.activeTabId}
              focusedPaneId={props.focusedPaneId}
              terminalCommands={props.terminalCommands}
              onSelectWorkspace={props.onSelect}
              onSelectTarget={props.onSelectTarget}
            />
          </div>
        ) : null
      }
      <div class="flex min-h-12 items-center gap-1 py-2 pr-2 pl-2">
        <DaemonSwitcher {...props.daemonSelection} />
        <StoaUpdateButton update={props.update} />
        {() => {
          const currentDaemon = read(props.daemonSelection.daemon);
          const summary = read(props.hostJobsSummary);
          if (!props.onOpenJobs || !currentDaemon || summary === undefined) return null;
          const online = currentDaemon.status === "online" && !currentDaemon.sleeping;
          const indicator = hostJobsIndicator(summary, online);
          return (
            <IconButton
              label={indicator.tooltip}
              tooltip={indicator.tooltip}
              class="relative"
              onClick={props.onOpenJobs}
            >
              <Clock />
              {indicator.tone !== "none" ? (
                <span
                  aria-hidden="true"
                  class={cn(
                    "pointer-events-none absolute top-1 right-1 size-2 rounded-full ring-2 ring-background",
                    indicator.tone === "error" ? "bg-destructive" : "bg-primary",
                  )}
                />
              ) : null}
            </IconButton>
          );
        }}
        <IconButton
          label={shortcutNames.settings}
          shortcut={shortcutLabel("settings")}
          class={() => (settingsOpen() ? "bg-interactive-selected text-foreground" : undefined)}
          aria-current={() => (settingsOpen() ? "page" : undefined)}
          onClick={props.onSettings}
        >
          <SettingsIcon />
        </IconButton>
      </div>
    </aside>
  );
}

/** Brings a hidden rail back, from the leading end of the Tab header. */
export function SidebarRevealButton(props: { onClick: () => void }): Child {
  return (
    <IconButton
      label={text("shell.sidebar.show")}
      tooltip
      class="sidebar-reveal pointer-events-auto relative z-10 flex-none"
      onClick={props.onClick}
    >
      <PanelLeft />
    </IconButton>
  );
}

/**
 * The actions the workspace drawer's header carries beside history, as the rail's header does:
 * the recently closed list and a new Workspace.
 */
export function MobileWorkspaceActions(props: {
  daemon: DaemonSelection["daemon"];
  onCreate: () => void;
  onClosedItems: () => void;
}): Child {
  const activity = mutationActivity();
  const creating = () => activity.busy("workspaceIndex");
  return (
    <div class="ml-auto flex items-center">
      <IconButton
        label={text("workspaces.closed.title")}
        class={drawerHeaderActionClass}
        onClick={props.onClosedItems}
      >
        <History />
      </IconButton>
      <IconButton
        label={shortcutNames.newWorkspace}
        class={drawerHeaderActionClass}
        onClick={props.onCreate}
        disabled={() => !read(props.daemon) || creating()}
        aria-busy={creating}
      >
        {() => (creating() ? <LoaderCircle class="animate-spin" /> : <FolderPlus />)}
      </IconButton>
    </div>
  );
}

/**
 * The workspace drawer's body under its header: the view switch and scrolling list,
 * fading out at an edge that hides rows, then the Daemon
 * switcher.
 */
export function MobileWorkspaceNavigation(props: {
  update: MaybeAccessor<StoaUpdate | null>;
  projection: MaybeAccessor<Projection>;
  workspaceIds: MaybeAccessor<readonly string[]>;
  attention: SidebarAttention;
  activeWorkspaceId: MaybeAccessor<string | null>;
  activeTabId: MaybeAccessor<string | null>;
  focusedPaneId: MaybeAccessor<string | null>;
  terminalCommands: MaybeAccessor<TerminalCommands>;
  onSelect: (id: string) => void;
  onSelectTarget: (workspaceId: string, target: Pick<FocusTarget, "tabId" | "paneId">) => void;
  hostJobsSummary?: MaybeAccessor<HostJobsSummary | undefined>;
  onOpenJobs?: () => void;
  onSettings: () => void;
  onReorder: (id: string, position: number) => void | Promise<void>;
  onClose: (workspace: Workspace) => void;
  onCloseTab: (tab: Tab) => void;
  onClosePane: (tab: Tab, paneId: string) => void;
  daemonSelection: DaemonSelection;
}): Child {
  const query = sidebarSearchQuery();
  // Computed, so that typing keeps the results it already shows instead of drawing them anew.
  const searching = computed(() => query().trim() !== "");
  return (
    <div class="flex min-h-0 flex-1 flex-col" data-search-scope="">
      <div class="px-2 pb-1">
        <SidebarSearchField query={query} drawer />
      </div>
      {() =>
        searching() ? (
          <div class="min-h-0 flex-1 overflow-y-auto px-2 pt-1 pb-2">
            <SidebarSearchResults
              query={query}
              projection={props.projection}
              workspaceIds={props.workspaceIds}
              activeTabId={props.activeTabId}
              focusedPaneId={props.focusedPaneId}
              terminalCommands={props.terminalCommands}
              onSelectWorkspace={props.onSelect}
              onSelectTarget={props.onSelectTarget}
            />
          </div>
        ) : null
      }
      <div class={() => cn("px-2", searching() && "hidden")}>
        <SidebarViews {...props.attention} drawer />
      </div>
      <nav
        aria-label={() =>
          showingProgress() ? text("shell.attention.progress") : text("shell.sidebar.workspaces")
        }
        ref={scrollEdges}
        class={() =>
          cn(
            "workspace-list scroll-edges min-h-0 flex-1 overflow-y-auto px-2 pb-2",
            searching() && "hidden",
          )
        }
      >
        {() =>
          showingProgress() ? (
            <SidebarProgress
              surface="drawer"
              attention={props.attention}
              projection={props.projection}
              workspaceIds={props.workspaceIds}
              activeTabId={props.activeTabId}
              focusedPaneId={props.focusedPaneId}
              onSelectTarget={props.onSelectTarget}
              onClosePane={props.onClosePane}
            />
          ) : (
            <WorkspaceTree
              surface="drawer"
              projection={props.projection}
              workspaceIds={props.workspaceIds}
              activeWorkspaceId={props.activeWorkspaceId}
              activeTabId={props.activeTabId}
              focusedPaneId={props.focusedPaneId}
              terminalCommands={props.terminalCommands}
              onSelectWorkspace={props.onSelect}
              onSelectTarget={props.onSelectTarget}
              onReorder={props.onReorder}
              onClose={props.onClose}
              onCloseTab={props.onCloseTab}
              onClosePane={props.onClosePane}
            />
          )
        }
      </nav>
      <div class="flex items-center gap-1 py-2 pr-2 pl-2">
        <DaemonSwitcher {...props.daemonSelection} drawer />
        <StoaUpdateButton update={props.update} drawer />
        {() => {
          const currentDaemon = read(props.daemonSelection.daemon);
          const summary = read(props.hostJobsSummary);
          if (!props.onOpenJobs || !currentDaemon || summary === undefined) return null;
          const online = currentDaemon.status === "online" && !currentDaemon.sleeping;
          const indicator = hostJobsIndicator(summary, online);
          return (
            <IconButton
              label={indicator.tooltip}
              class="relative size-11 [&_svg]:size-5"
              onClick={props.onOpenJobs}
            >
              <Clock />
              {indicator.tone !== "none" ? (
                <span
                  aria-hidden="true"
                  class={cn(
                    "pointer-events-none absolute top-2 right-2 size-2 rounded-full ring-2 ring-background",
                    indicator.tone === "error" ? "bg-destructive" : "bg-primary",
                  )}
                />
              ) : null}
            </IconButton>
          );
        }}
        <IconButton
          label={shortcutNames.settings}
          class="size-11 [&_svg]:size-5"
          onClick={props.onSettings}
        >
          <SettingsIcon />
        </IconButton>
      </div>
    </div>
  );
}
