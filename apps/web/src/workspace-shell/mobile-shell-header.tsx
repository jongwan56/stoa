import { type Child, computed, type MaybeAccessor, read } from "@stoa/view";
import { text } from "@/i18n/text";
import { Button } from "@/ui/button";
import { DrawerContent, DrawerHeader, DrawerTrigger } from "@/ui/drawer";
import { IconButton } from "@/ui/icon-button";
import { Menu, PanelRight } from "@/ui/icons";
import { conversationEntryLabel, VoiceLiveMark } from "../components/conversation-panel";
import { HandleOutcomeButton } from "../components/handle-outcome-button";
import { IdentityLabel, identityTitles } from "../components/identity";
import {
  MobilePaneNavigation,
  type MobilePaneNavigationProps,
} from "../components/mobile-pane-navigation";
import { NavigationHistoryControls } from "../components/navigation-history-controls";
import { PaneHostUpdateButton } from "../components/pane-host-update-button";
import { PaneJobsButton } from "../components/pane-jobs-button";
import { PaneNotificationsButton } from "../components/pane-notifications-button";
import { PaneServers } from "../components/pane-servers";
import type { StoaUpdate } from "../components/stoa-update";
import type { HostJobsSummary, Tab, Workspace } from "../generated/v3-server-message.schema";
import type { Projection } from "../model";
import type { HistoryDestination } from "../navigation-history";
import type { Versions } from "../versions";
import { workspaceFallbackTitle } from "../workspace-creation";
import type { TerminalCommands } from "../workspace-tree";
import {
  connectionLabel,
  type DaemonSelection,
  daemonStatusLabel,
  StatusDot,
} from "./daemon-switcher";
import {
  MobileWorkspaceActions,
  MobileWorkspaceNavigation,
  type NavigationHistoryState,
} from "./workspace-sidebar";

type WorkspaceNavigationProps = Parameters<typeof MobileWorkspaceNavigation>[0];

/** The compact header: the brand trigger for the workspace drawer, then the current Tab and Pane
 * switcher, or the Workspace and Host names when no Pane is open, and at the trailing end the
 * Assistant, which slides in from that edge as the workspace drawer does from the other. Sits inside
 * the App's Drawer. */
export function MobileShellHeader(props: {
  daemonSelection: DaemonSelection;
  compact: MaybeAccessor<boolean>;
  history: NavigationHistoryState;
  titleForLocation: (location: HistoryDestination) => string;
  versions: MaybeAccessor<Versions | null>;
  update: MaybeAccessor<StoaUpdate | null>;
  projection: MaybeAccessor<Projection>;
  workspaceIds: WorkspaceNavigationProps["workspaceIds"];
  attention: WorkspaceNavigationProps["attention"];
  workspace: MaybeAccessor<Workspace | null | undefined>;
  tab: MaybeAccessor<Tab | null | undefined>;
  activeWorkspaceId: MaybeAccessor<string | null>;
  focusedPaneId: MaybeAccessor<string | null>;
  /** The working directory of an Agent Pane, or null for other Panes. */
  paneCwd: (paneId: string) => string | null;
  terminalCommands: MaybeAccessor<TerminalCommands>;
  paneNavigationOpen: MaybeAccessor<boolean>;
  onPaneNavigationOpenChange: (open: boolean) => void;
  onDrawerOpenChange: (open: boolean) => void;
  onSelectWorkspace: (id: string) => void;
  onSelectTarget: WorkspaceNavigationProps["onSelectTarget"];
  onCreateWorkspace: () => void;
  onClosedItems: () => void;
  hostJobsSummary?: MaybeAccessor<HostJobsSummary | undefined>;
  onOpenJobs?: () => void;
  onOpenConversation?: () => void;
  onSettings: () => void;
  onReorderWorkspace: WorkspaceNavigationProps["onReorder"];
  onCloseWorkspace: WorkspaceNavigationProps["onClose"];
  onCloseTab: WorkspaceNavigationProps["onCloseTab"];
  onClosePane: WorkspaceNavigationProps["onClosePane"];
  onSelectPane: MobilePaneNavigationProps["onSelect"];
}): Child {
  const daemon = () => read(props.daemonSelection.daemon);
  const projection = () => read(props.projection);
  const titleFor = identityTitles();
  const workspace = () => read(props.workspace);
  const tab = () => read(props.tab);
  const focusedPaneId = () => read(props.focusedPaneId);
  const compact = () => read(props.compact);
  const hasDaemon = computed(() => Boolean(daemon()));
  const workspaceId = computed(() => workspace()?.id ?? null);
  const paneMenuId = computed(() => (compact() ? focusedPaneId() : null));
  const switcherTab = computed(() => {
    const current = tab();
    const paneId = focusedPaneId();
    return compact() && current && paneId && current.panes[paneId] ? current.id : null;
  });
  return (
    <div
      class="mobile-shell-header keyboard-fold hidden shrink-0 items-center gap-1 border-b border-border bg-surface [--keyboard-fold-top:env(safe-area-inset-top)] pt-[max(4px,env(safe-area-inset-top))] pr-[max(var(--spacing-2),env(safe-area-inset-right))] pb-1 pl-[max(var(--spacing-2),env(safe-area-inset-left))] group-data-[compact=true]/shell:flex"
      data-tauri-drag-region="deep"
    >
      <DrawerTrigger>
        {(trigger) => (
          <Button
            {...trigger}
            variant="ghost"
            class="mobile-brand-trigger relative size-11 rounded-full hover:bg-interactive-hover active:bg-interactive-pressed [&_.status-dot]:absolute [&_.status-dot]:top-[9px] [&_.status-dot]:right-[9px] [&_.status-dot]:size-[7px] [&_.status-dot]:ring-2 [&_.status-dot]:ring-surface [&>svg]:size-5"
            aria-label={text("shell.mobile.switchWorkspace")}
          >
            <Menu />
            {() =>
              hasDaemon() ? (
                <>
                  <StatusDot
                    status={() =>
                      daemon()?.sleeping ? "offline" : (daemon()?.status ?? "offline")
                    }
                  />
                  <span class="sr-only">
                    {() => daemonStatusLabel(daemon()?.status, daemon()?.sleeping)}
                  </span>
                </>
              ) : null
            }
          </Button>
        )}
      </DrawerTrigger>
      <DrawerContent
        side="left"
        class="touch-pan-y gap-0 bg-background p-0"
        showCloseButton={false}
        aria-label={text("shell.mobile.workspaceNavigation")}
      >
        <DrawerHeader class="flex-row items-center p-(--spacing-chrome)">
          <NavigationHistoryControls
            back={props.history.back}
            forward={props.history.forward}
            go={props.history.go}
            titleForLocation={props.titleForLocation}
            mobile
          />
          <MobileWorkspaceActions
            daemon={daemon}
            onCreate={() => {
              props.onCreateWorkspace();
              props.onDrawerOpenChange(false);
            }}
            onClosedItems={() => {
              props.onDrawerOpenChange(false);
              props.onClosedItems();
            }}
          />
        </DrawerHeader>
        <MobileWorkspaceNavigation
          update={props.update}
          projection={projection}
          workspaceIds={props.workspaceIds}
          attention={props.attention}
          daemonSelection={props.daemonSelection}
          activeWorkspaceId={props.activeWorkspaceId}
          onSelect={(id) => {
            props.onSelectWorkspace(id);
            props.onDrawerOpenChange(false);
          }}
          activeTabId={() => tab()?.id ?? null}
          focusedPaneId={focusedPaneId}
          terminalCommands={props.terminalCommands}
          onSelectTarget={(id, target) => {
            props.onSelectTarget(id, target);
            props.onDrawerOpenChange(false);
          }}
          hostJobsSummary={props.hostJobsSummary}
          onOpenJobs={
            props.onOpenJobs
              ? () => {
                  props.onDrawerOpenChange(false);
                  props.onOpenJobs?.();
                }
              : undefined
          }
          onSettings={() => {
            props.onSettings();
            props.onDrawerOpenChange(false);
          }}
          onReorder={props.onReorderWorkspace}
          onClose={props.onCloseWorkspace}
          onCloseTab={props.onCloseTab}
          onClosePane={props.onClosePane}
        />
      </DrawerContent>
      {() =>
        switcherTab() ? (
          <MobilePaneNavigation
            tab={() => tab() as Tab}
            projection={projection}
            daemonId={() => {
              const owner = projection().workspaces[(tab() as Tab).workspaceId];
              return owner?.daemonId ?? "";
            }}
            workspaceTitle={() => {
              const owner = projection().workspaces[(tab() as Tab).workspaceId];
              if (!owner) throw new Error("Missing Workspace for compact Pane navigation");
              return titleFor(owner.id, workspaceFallbackTitle(owner.name));
            }}
            paneId={() => focusedPaneId() as string}
            cwd={() => props.paneCwd(focusedPaneId() as string)}
            agentStatuses={() => projection().agentStatuses}
            open={props.paneNavigationOpen}
            onOpenChange={props.onPaneNavigationOpenChange}
            onSelect={props.onSelectPane}
            terminalCommands={props.terminalCommands}
          />
        ) : (
          <div class="grid min-w-0 flex-1">
            <strong class="overflow-hidden text-title font-semibold text-ellipsis whitespace-nowrap">
              {() => {
                const id = workspaceId();
                return id ? (
                  <IdentityLabel
                    id={id}
                    fallback={() => workspaceFallbackTitle(workspace()?.name ?? "")}
                  />
                ) : (
                  "Stoa"
                );
              }}
            </strong>
            <small class="overflow-hidden text-caption text-ellipsis whitespace-nowrap text-muted-foreground">
              {() => daemon()?.name ?? connectionLabel(read(props.daemonSelection.connection))}
            </small>
          </div>
        )
      }
      {() => {
        const paneId = paneMenuId();
        return paneId ? (
          <>
            <PaneHostUpdateButton
              mobile
              pane={() => tab()?.panes[paneId]}
              daemonId={() => daemon()?.id ?? ""}
              daemonStatus={() => daemon()?.status ?? "offline"}
              agentStatus={() => projection().agentStatuses[paneId]}
              versions={props.versions}
            />
            <PaneServers
              mobile
              paneId={paneId}
              host={() => {
                const current = daemon();
                return current?.status === "online" &&
                  !current.sleeping &&
                  tab()?.panes[paneId]?.content.type === "rootAgent"
                  ? current.id
                  : null;
              }}
            />
            <PaneJobsButton
              mobile
              daemonId={() => daemon()?.id ?? ""}
              daemonStatus={() => daemon()?.status ?? "offline"}
              daemonSleeping={() => Boolean(daemon()?.sleeping)}
              paneId={paneId}
            />
            <HandleOutcomeButton
              paneId={paneId}
              status={() => projection().agentStatuses[paneId]}
              class="size-11 flex-none rounded-full text-muted-foreground hover:bg-interactive-hover hover:text-foreground active:bg-interactive-pressed [&>svg]:size-5"
            />
            {() =>
              tab()?.panes[paneId]?.content.type === "rootAgent" ? (
                <PaneNotificationsButton
                  onlyWhenMuted
                  paneId={paneId}
                  status={() => projection().agentStatuses[paneId]}
                  class="size-11 flex-none rounded-full text-muted-foreground hover:bg-interactive-hover hover:text-foreground active:bg-interactive-pressed [&>svg]:size-5"
                />
              ) : null
            }
          </>
        ) : null;
      }}
      {props.onOpenConversation ? (
        <IconButton
          label={conversationEntryLabel}
          class="relative size-11 flex-none rounded-full text-muted-foreground hover:bg-interactive-hover hover:text-foreground active:bg-interactive-pressed [&>svg]:size-5"
          onClick={props.onOpenConversation}
          disabled={() => !hasDaemon()}
        >
          <PanelRight />
          <VoiceLiveMark />
        </IconButton>
      ) : null}
    </div>
  );
}
