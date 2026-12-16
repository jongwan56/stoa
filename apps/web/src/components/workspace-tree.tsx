import {
  type Accessor,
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
import { text } from "@/i18n/text";
import { mutationActivity } from "@/ui/app-context";
import { Hint } from "@/ui/hint";
import { IconButton } from "@/ui/icon-button";
import {
  Bot,
  CircleCheck,
  Clock,
  CornerDownRight,
  File,
  FolderOpen,
  GitBranch,
  Globe,
  LoaderCircle,
  Plus,
  Sparkles,
  Split,
  TerminalSquare,
  X,
} from "@/ui/icons";
import { canSetOutcomeHandled, outcomeHandler } from "../agent-outcome";
import {
  agentStatusLabel,
  attentionKind,
  backgroundStatusText,
  completionStatusText,
  isOutcome,
  outcomeStatusText,
  unreadBackgroundWait,
  waitsOnBackground,
} from "../agent-status";
import { shortcutNames } from "../app-shortcuts";
import type { Tab, Workspace } from "../generated/v3-server-message.schema";
import { agentLabels } from "../host-agents";
import { navigationRowTitle } from "../identity-title";
import { cn } from "../lib/utils";
import type { Projection } from "../model";
import { useHostJobs } from "../pane-jobs";
import { type PaneIconKind, paneIconKey, paneKindLabel, splitIconKey } from "../pane-kind";
import { type PaneOriginKind, type ResolvedPaneOrigin, resolvePaneOrigin } from "../pane-origin";
import { paneLabel, tabLabel } from "../pane-titles";
import { coarsePointer } from "../touch-input";
import { workspaceFallbackTitle } from "../workspace-creation";
import { ItemMenuButton, ItemTitleButton } from "../workspace-shell/item-command-menu";
import { commandContext, type WorkspaceItem } from "../workspace-shell/item-commands";
import {
  movedTabIds,
  registerTabDropSurface,
  tabDrag,
  tabTransfer,
} from "../workspace-shell/tab-moves";
import {
  type TerminalCommands,
  type WorkspaceTreePane,
  type WorkspaceTreeTab,
  workspaceTree,
  workspaceTreeSummary,
} from "../workspace-tree";
import { AgentStatusIndicator } from "./agent-status-indicator";
import { IdentityLabel, identityTitles } from "./identity";
import { hasProviderIcon, providerIcon } from "./provider-icon";
import { type SortableActivator, SortableList } from "./sortable-list";

type TreeSurface = "rail" | "drawer";
type RowSurface = TreeSurface | "sheet";
type Target = { tabId: string; paneId?: string };

/** A Pane's kind; Agent Panes draw their provider's mark when Stoa has one. */
export function PaneKindIcon(props: {
  kind: PaneIconKind;
  provider?: string;
  class?: string;
  monochrome?: boolean;
}): Child {
  const provider = props.provider ?? "";
  if ((props.kind === "agent" || props.kind === "subagent") && hasProviderIcon(provider))
    return providerIcon({ provider, class: props.class, monochrome: props.monochrome });
  const IconView = paneIcons[props.kind];
  return <IconView class={props.class} />;
}

const paneIcons = {
  agent: Bot,
  subagent: Bot,
  terminal: TerminalSquare,
  git: GitBranch,
  browser: Globe,
  file: File,
  files: FolderOpen,
  fork: Split,
} satisfies Record<PaneIconKind, typeof Bot>;

/** A Tab's Panes by their icons, in layout order. One Pane draws its icon alone; several stack as
 * discs, each tucked under the one before it, so they read as the Panes of one Tab. Past `limit`
 * discs the rest are counted. */
export function TabPaneIcons(props: {
  item: MaybeAccessor<WorkspaceTreeTab>;
  limit?: number;
  class?: string;
}): Child {
  const limit = props.limit ?? 4;
  const keys = computed(() => read(props.item).panes.map((item) => paneIconKey(item.pane)), {
    equals: (a, b) => a.length === b.length && a.every((key, index) => key === b[index]),
  });
  return () => {
    const all = keys();
    const [single = ""] = all;
    if (all.length <= 1) {
      const [kind, provider] = splitIconKey(single);
      return <PaneKindIcon kind={kind} provider={provider} class={cn("size-4", props.class)} />;
    }
    const shown = all.slice(0, limit);
    return (
      <span
        class={cn("tab-pane-icons isolate inline-flex items-center", props.class)}
        aria-hidden="true"
      >
        {shown.map((key, index) => {
          const [kind, provider] = splitIconKey(key);
          // A provider's mark fills its box; line icons carry their own margin.
          const mark = (kind === "agent" || kind === "subagent") && hasProviderIcon(provider);
          return (
            <span class="tab-pane-icon" style={{ "z-index": String(shown.length - index) }}>
              <PaneKindIcon kind={kind} provider={provider} class={mark ? "size-3.5" : "size-3"} />
            </span>
          );
        })}
        {all.length > limit ? (
          <span class="pl-1 text-caption tabular-nums text-muted-foreground">
            +{all.length - limit}
          </span>
        ) : null}
      </span>
    );
  };
}

function paneStatusText(item: WorkspaceTreePane) {
  if (item.agent?.pendingQuestion && item.agent.state === "running")
    return text("workspaces.tree.questionWaiting");
  if (waitsOnBackground(item.agent))
    return backgroundStatusText(item.agent?.backgroundTasks, {
      unread: unreadBackgroundWait(item.agent),
    });
  if (item.agent?.state === "completed") return completionStatusText(item.agent);
  if (item.agent && isOutcome(item.agent.state))
    return outcomeStatusText(item.agent.state, item.agent);
  if (item.agent) return agentStatusLabel(item.agent.state);
  if (item.command) return text("workspaces.tree.commandRunning", { command: item.command });
  return null;
}

const paneOriginIcons = {
  job: Clock,
  agent: CornerDownRight,
  assistant: Sparkles,
} satisfies Record<PaneOriginKind, typeof Clock>;

/** Quiet 12px mark showing when a Pane was opened by a Host job, another agent or Assistant. */
function PaneOriginIndicator(props: { origin: Accessor<ResolvedPaneOrigin | null> }): Child {
  return () => {
    const value = props.origin();
    if (!value) return null;
    const Icon = paneOriginIcons[value.kind];
    return (
      <Hint text={() => value.label}>
        {(trigger) => (
          <span
            ref={trigger.ref}
            data-slot="pane-origin"
            data-origin={value.kind}
            class="ml-1 grid size-4 flex-none place-items-center text-muted-foreground [&_svg]:size-3"
            aria-hidden="true"
          >
            <Icon />
          </span>
        )}
      </Hint>
    );
  };
}

/** Compact icon + source label for two-line In progress rows. */
function PaneOriginCaption(props: { origin: Accessor<ResolvedPaneOrigin | null> }): Child {
  return () => {
    const value = props.origin();
    if (!value) return null;
    const Icon = paneOriginIcons[value.kind];
    return (
      <>
        <span class="flex-none" aria-hidden="true">
          ·
        </span>
        <Hint text={() => value.label}>
          {(trigger) => (
            <span
              ref={trigger.ref}
              data-slot="pane-origin"
              data-origin={value.kind}
              class="inline-flex min-w-0 flex-1 items-center gap-1 text-muted-foreground"
              aria-hidden="true"
            >
              <Icon class="size-3 flex-none" />
              <span class="min-w-0 truncate">{value.caption}</span>
            </span>
          )}
        </Hint>
      </>
    );
  };
}

/** An Agent's turn state or the command a Terminal runs; everything else stays quiet. */
function PaneActivity(props: { item: Accessor<WorkspaceTreePane> }): Child {
  const kind = computed(() => {
    const item = props.item();
    return item.agent ? "agent" : item.command ? "command" : "none";
  });
  const agent = () => props.item().agent;
  const command = () => props.item().command ?? "";
  return () => {
    const value = kind();
    if (value === "agent")
      return (
        <AgentStatusIndicator
          sidebar
          state={() => agent()?.state}
          read={() => agent()?.read}
          handled={() => agent()?.handled}
          pendingQuestion={() => agent()?.pendingQuestion}
          backgroundTasks={() => agent()?.backgroundTasks}
          class="grid size-[18px] min-w-[18px] place-items-center [&_svg]:size-3"
        />
      );
    if (value === "none") return null;
    return (
      <Hint text={() => text("workspaces.tree.commandRunning", { command: command() })}>
        {(trigger) => (
          <span
            ref={trigger.ref}
            class="terminal-activity inline-flex min-w-0 max-w-[45%] flex-none items-center gap-1 text-caption text-muted-foreground"
          >
            <span class="size-1.5 flex-none rounded-full bg-primary" aria-hidden="true" />
            <span class="min-w-0 truncate font-[family-name:var(--terminal-font-family)]">
              {command}
            </span>
          </span>
        )}
      </Hint>
    );
  };
}

/**
 * The word a progress row's caption leads with while its Agent waits on the user: a question, or an
 * unread failed or interrupted turn, in the ink its state icon takes.
 */
function PaneAttentionWord(props: { item: Accessor<WorkspaceTreePane> }): Child {
  const word = computed(() => {
    const agent = props.item().agent;
    if (!agent) return null;
    if (attentionKind(agent) === "question")
      return { label: text("shell.attention.needsAnswer"), ink: "text-warning" };
    if (agent.read || (agent.state !== "failed" && agent.state !== "interrupted")) return null;
    return {
      label: agentStatusLabel(agent.state),
      ink: agent.state === "failed" ? "text-destructive" : "text-warning",
    };
  });
  return () => {
    const value = word();
    if (!value) return null;
    return (
      <>
        <span class={cn("flex-none font-medium", value.ink)} data-slot="attention-word">
          {value.label}
        </span>
        <span class="flex-none" aria-hidden="true">
          ·
        </span>
      </>
    );
  };
}

function summaryLabel(tree: readonly WorkspaceTreeTab[]) {
  const summary = workspaceTreeSummary(tree);
  const questions = summary.agents.filter(
    (status) => status.pendingQuestion && status.state === "running",
  ).length;
  return [
    text("workspaces.count.tabs", { count: tree.length }),
    text("workspaces.count.panes", { count: summary.panes }),
    ...(summary.agents.length
      ? [text("workspaces.count.agents", { count: summary.agents.length })]
      : []),
    ...(questions ? [text("workspaces.count.questions", { count: questions })] : []),
    ...(summary.commands ? [text("workspaces.count.commands", { count: summary.commands })] : []),
  ].join(", ");
}

export interface WorkspaceTreeProps {
  projection: MaybeAccessor<Projection>;
  workspaceIds: MaybeAccessor<readonly string[]>;
  surface: TreeSurface;
  activeWorkspaceId: MaybeAccessor<string | null>;
  /** The open Tab of the active Workspace. */
  activeTabId: MaybeAccessor<string | null>;
  /** The focused Pane of the open Tab. */
  focusedPaneId: MaybeAccessor<string | null>;
  terminalCommands?: MaybeAccessor<TerminalCommands | undefined>;
  onSelectWorkspace: (id: string) => void;
  onSelectTarget: (workspaceId: string, target: Target) => void;
  onReorder: (id: string, position: number) => void | Promise<void>;
  onClose: (workspace: Workspace) => void;
  onCloseTab: (tab: Tab) => void;
  onClosePane: (tab: Tab, paneId: string) => void;
}

export function WorkspaceTree(props: WorkspaceTreeProps): Child {
  const projection = () => read(props.projection);
  const commands = () => read(props.terminalCommands);
  const workspaceIds = () => read(props.workspaceIds);
  const tabIdsOf = (id: string) => {
    const workspace = projection().workspaces[id];
    return workspace && movedTabIds(workspace);
  };
  // A Tab dragged from a Workspace with others can start a Workspace of its own here.
  const startsWorkspace = computed(() => {
    const drag = tabDrag();
    return Boolean(
      drag &&
        workspaceIds().includes(drag.workspaceId) &&
        (tabIdsOf(drag.workspaceId)?.length ?? 0) > 1,
    );
  });
  const newWorkspaceTarget = () => tabDrag()?.target?.kind === "new";
  const surface = (element: HTMLElement) =>
    onCleanup(registerTabDropSurface({ element, tabIds: (id) => untrack(() => tabIdsOf(id)) }));
  return (
    <div ref={surface} class="workspace-tree">
      <SortableList
        portalOverlay={props.surface === "drawer"}
        ids={workspaceIds}
        direction="vertical"
        onReorder={props.onReorder}
        itemClassName={() => "workspace-row mb-4 last:mb-0"}
      >
        {(id, activator) => {
          const workspace = computed(() => projection().workspaces[id]);
          const active = () => id === read(props.activeWorkspaceId);
          return (
            <Show when={() => Boolean(workspace())}>
              <WorkspaceNode
                surface={props.surface}
                workspace={() => workspace() as Workspace}
                projection={projection}
                activator={activator}
                active={active}
                activeTabId={() => (active() ? read(props.activeTabId) : null)}
                focusedPaneId={() => (active() ? read(props.focusedPaneId) : null)}
                terminalCommands={commands}
                onSelect={() => props.onSelectWorkspace(id)}
                onSelectTarget={(target) => props.onSelectTarget(id, target)}
                onClose={() => {
                  const current = untrack(workspace);
                  if (current) props.onClose(current);
                }}
                onCloseTab={props.onCloseTab}
                onClosePane={props.onClosePane}
              />
            </Show>
          );
        }}
      </SortableList>
      <Show when={startsWorkspace}>
        <div
          data-tab-drop-new=""
          data-tab-drop-target={() => (newWorkspaceTarget() ? "true" : undefined)}
          data-tree-surface={props.surface}
          class={cn(
            "tab-drop-new mt-3 flex items-center gap-2 rounded-md border border-dashed px-2 text-muted-foreground",
            treeRowSize,
          )}
          aria-hidden="true"
        >
          <Plus class="size-4 flex-none" />
          <span class="min-w-0 truncate">{shortcutNames.newWorkspace}</span>
        </div>
      </Show>
    </div>
  );
}

const noPanes: ReadonlySet<string> = new Set();

/** Retains the rows departing a list of Panes for one layout motion, so they can fold away. */
export function leavingPanes(listed: Accessor<ReadonlySet<string>>): Accessor<ReadonlySet<string>> {
  let trace = { listed: untrack(listed), leaving: noPanes };
  const expired = signal<ReadonlySet<string> | null>(null);
  const leaving = computed(() => {
    const current = listed();
    const done = expired();
    if (current !== trace.listed) {
      const next = new Set<string>();

      for (const id of trace.leaving) if (!current.has(id)) next.add(id);
      for (const id of trace.listed) if (!current.has(id)) next.add(id);
      trace = { listed: current, leaving: next.size > 0 ? next : noPanes };
    } else if (done === trace.leaving) {
      trace = { ...trace, leaving: noPanes };
    }
    return trace.leaving;
  });
  effect(() => {
    const value = leaving();
    if (value.size === 0) return;
    const timer = window.setTimeout(() => expired.set(value), layoutMotion().duration);
    onCleanup(() => window.clearTimeout(timer));
  });
  return leaving;
}

/** The design system's layout motion, in the form the Web Animations API takes. */
function layoutMotion() {
  const style = getComputedStyle(document.documentElement);
  const duration = Number.parseFloat(style.getPropertyValue("--motion-layout"));
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  return {
    duration: reduced || !Number.isFinite(duration) ? 0 : duration,
    easing: style.getPropertyValue("--motion-ease-emphasized").trim() || "ease-out",
  };
}

/**
 * Folds a leaving row to nothing on the layout curve, clipping what it holds. It measures the row
 * first, since WebKit cannot animate from an automatic height, and undoes the fold if the row stays
 * after all.
 */
function foldAway(element: HTMLElement | null) {
  if (!element || typeof element.animate !== "function") return;
  const { duration, easing } = layoutMotion();
  const style = getComputedStyle(element);
  const animation = element.animate(
    [
      {
        height: `${element.getBoundingClientRect().height}px`,
        paddingTop: style.paddingTop,
        paddingBottom: style.paddingBottom,
        marginBottom: style.marginBottom,
        opacity: 1,
      },
      { height: "0px", paddingTop: "0px", paddingBottom: "0px", marginBottom: "0px", opacity: 0 },
    ],
    { duration, easing, fill: "forwards" },
  );
  const { overflow } = element.style;
  element.style.overflow = "hidden";
  return () => {
    animation.cancel();
    element.style.overflow = overflow;
  };
}

/** Runs `fold` on the element while `folding` holds, undoing it when it stops or the row goes. */
function foldWhile(
  folding: Accessor<boolean>,
  fold: (element: HTMLElement) => (() => void) | undefined,
) {
  return (element: HTMLElement) => {
    effect(() => {
      if (!folding()) return;
      const undo = untrack(() => fold(element));
      if (undo) onCleanup(undo);
    });
  };
}

function WorkspaceNode(props: {
  surface: TreeSurface;
  workspace: Accessor<Workspace>;
  projection: Accessor<Projection>;
  activator: SortableActivator;
  active: Accessor<boolean>;
  activeTabId: Accessor<string | null>;
  focusedPaneId: Accessor<string | null>;
  terminalCommands: Accessor<TerminalCommands | undefined>;
  onSelect: () => void;
  onSelectTarget: (target: Target) => void;
  onClose: () => void;
  onCloseTab: (tab: Tab) => void;
  onClosePane: (tab: Tab, paneId: string) => void;
}): Child {
  const titleFor = identityTitles();
  const activity = mutationActivity();
  const drawer = props.surface === "drawer";
  const workspace = props.workspace;
  const id = untrack(workspace).id;
  const tree = computed(() => {
    const projection = props.projection();
    const current = workspace();
    return workspaceTree(
      { ...current, tabIds: [...movedTabIds(current)] },
      projection.tabs,
      projection.agentStatuses,
      props.terminalCommands(),
    );
  });
  const fallbackTitle = () => workspaceFallbackTitle(workspace().name);
  const title = () => titleFor(id, fallbackTitle());
  const closing = () => activity.pending({ type: "workspaceDelete", workspaceId: id });
  const workspaceItem = (): WorkspaceItem => ({ kind: "workspace", workspace: workspace() });
  const context = commandContext();
  const shownIds = computed(() => tree().map((item) => item.tab.id), {
    equals: (a, b) => a.length === b.length && a.every((id, index) => id === b[index]),
  });
  // Where a Tab dragged from another Workspace would land in this one.
  const dropTarget = computed(() => {
    const target = tabDrag()?.target;
    return target?.kind === "workspace" && target.workspaceId === id ? target : null;
  });
  const transfer = tabTransfer(
    () => id,
    (tabId, target) =>
      context(workspaceItem(), false).moveTabToWorkspace(untrack(workspace), tabId, target),
  );
  const renderTab = (item: Accessor<WorkspaceTreeTab>, activator: SortableActivator) => {
    const tabId = untrack(item).tab.id;
    const active = () => tabId === props.activeTabId();
    return (
      <TabNode
        surface={props.surface}
        item={item}
        projection={props.projection}
        daemonId={() => workspace().daemonId}
        workspaceTitle={title}
        activator={activator}
        active={active}
        focusedPaneId={() => (active() ? props.focusedPaneId() : null)}
        onSelectTarget={props.onSelectTarget}
        onCloseTab={props.onCloseTab}
        onClosePane={props.onClosePane}
      />
    );
  };
  const empty = computed(() => tree().length === 0);
  return (
    <>
      <div
        class="tree-item workspace-heading navigation-action-row"
        data-tree-surface={props.surface}
        data-tab-drop-target={() => (dropTarget() ? "true" : undefined)}
      >
        <ItemTitleButton
          item={workspaceItem}
          surface={`${props.surface}-workspace-context`}
          variant="ghost"
          activator={props.activator}
          type="button"
          class={cn(treeRowClass(props.surface), "font-semibold text-foreground")}
          aria-label={() => `${title()}, ${summaryLabel(tree())}`}
          aria-current={() => (props.active() ? "page" : undefined)}
          onClick={props.onSelect}
        >
          <span class={treeContentClass}>
            <span class={treeTitleClass}>
              <IdentityLabel id={id} fallback={fallbackTitle} />
            </span>
          </span>
        </ItemTitleButton>
        <TreeActions
          surface={props.surface}
          item={workspaceItem}
          title={title}
          pending={closing}
          railActions={() => (
            <CloseAction
              label={() => text("workspaces.tree.closeWorkspace", { title: title() })}
              pending={closing}
              onClose={props.onClose}
            />
          )}
        />
      </div>
      <div class="workspace-tabs" data-tab-drop-list="">
        {() =>
          empty() ? (
            <div
              class={cn("tree-empty flex items-center text-muted-foreground", treeRowSize)}
              data-tree-surface={props.surface}
            >
              {text("workspaces.tree.noOpenTabs")}
            </div>
          ) : (
            <SortableList
              portalOverlay={drawer}
              ids={shownIds}
              direction="vertical"
              transfer={transfer}
              onReorder={(id, position) => {
                const target = untrack(shownIds)[position];
                const owner = untrack(workspace);
                if (target)
                  return context(workspaceItem(), false).moveTab(
                    owner,
                    id,
                    owner.tabIds.indexOf(target),
                  );
              }}
              itemClassName={(tabId) => {
                const target = dropTarget();
                if (!target) return "";
                if (target.before === tabId) return "tab-drop-before";
                return target.before === null && shownIds().at(-1) === tabId
                  ? "tab-drop-after"
                  : "";
              }}
            >
              {(tabId, activator) => {
                // The floating copy keeps the row it carries after the row leaves for another
                // Workspace.
                let carried: WorkspaceTreeTab | undefined;
                const item = computed(() => {
                  carried = tree().find((entry) => entry.tab.id === tabId) ?? carried;
                  return carried;
                });
                return (
                  <Show when={() => Boolean(item())}>
                    {() => renderTab(() => item() as WorkspaceTreeTab, activator)}
                  </Show>
                );
              }}
            </SortableList>
          )
        }
      </div>
    </>
  );
}

function TreeActions(props: {
  surface: RowSurface;
  item: Accessor<WorkspaceItem>;
  title: Accessor<string>;
  pending: Accessor<boolean>;
  railActions?: () => Child;
}): Child {
  const rail = props.surface === "rail";
  const inlineRailActions = computed(() => rail && !coarsePointer());
  const kind = untrack(props.item).kind;
  return (
    <div class="tree-actions navigation-actions flex items-center rounded-r-md">
      <span class="navigation-action-slot">
        <ItemMenuButton
          item={props.item}
          label={() => text("general.action.menu", { name: props.title() })}
          surface={`${props.surface}-${kind}`}
          pending={() => (inlineRailActions() ? false : props.pending())}
          touch="reach"
          class={props.surface === "sheet" ? "size-11 [&_svg]:size-5" : "size-6 rounded-md"}
        />
      </span>
      <Show when={inlineRailActions}>{() => props.railActions?.()}</Show>
    </div>
  );
}

function CloseAction(props: {
  label: Accessor<string>;
  pending: Accessor<boolean>;
  onClose: () => void;
}): Child {
  return (
    <span class="navigation-action-slot">
      <IconButton
        label={props.label}
        touch="reach"
        class="tree-close size-6 rounded-md text-muted-foreground hover:bg-interactive-hover hover:text-foreground active:bg-interactive-pressed [&_svg]:size-3.5"
        disabled={props.pending}
        aria-busy={props.pending}
        onClick={props.onClose}
      >
        {() => (props.pending() ? <LoaderCircle class="animate-spin" /> : <X />)}
      </IconButton>
    </span>
  );
}

/**
 * A fine-pointer rail row's way to mark its completion handled, beside close; coarse-pointer rail
 * rows and the compact drawer keep only the row's menu visible.
 */
function HandleAction(props: { label: Accessor<string>; onHandle: () => void }): Child {
  return (
    <IconButton
      label={props.label}
      class="tree-handle size-6 rounded-md text-muted-foreground hover:bg-interactive-hover hover:text-foreground active:bg-interactive-pressed [&_svg]:size-3.5"
      onClick={props.onHandle}
    >
      <CircleCheck />
    </IconButton>
  );
}

const treeRowSize = "h-(--tree-row-height) min-h-(--tree-row-height) text-control";

function treeRowClass(surface: RowSurface) {
  return cn(
    "tree-target navigation-target justify-self-stretch min-w-0 touch-manipulation gap-0 rounded-md border-0 pr-0 text-left font-normal",
    surface === "sheet" ? "h-auto min-h-11 rounded-xl py-2 text-control" : treeRowSize,
  );
}
const treeContentClass = "navigation-content flex min-w-0 items-center";
const treeTitleClass = "min-w-0 flex-1 truncate";

function TabNode(props: {
  surface: TreeSurface;
  item: Accessor<WorkspaceTreeTab>;
  projection: Accessor<Projection>;
  daemonId: Accessor<string>;
  workspaceTitle: Accessor<string>;
  activator?: SortableActivator;
  active: Accessor<boolean>;
  focusedPaneId: Accessor<string | null>;
  onSelectTarget: (target: Target) => void;
  onCloseTab: (tab: Tab) => void;
  onClosePane: (tab: Tab, paneId: string) => void;
}): Child {
  const titleFor = identityTitles();
  const activity = mutationActivity();
  const tab = () => props.item().tab;
  const tabId = untrack(tab).id;
  const fallback = tabLabel(tab);
  const title = () => titleFor(tabId, fallback());
  const paneCount = computed(() => Object.keys(tab().panes).length);
  const tabItem = (): WorkspaceItem => ({ kind: "tab", tab: tab() });
  const closing = () => activity.pending({ type: "tabDelete", tabId });
  return (
    <div class="tree-tab" data-tab-id={tabId}>
      <div class="tree-item navigation-action-row" data-tree-surface={props.surface}>
        <ItemTitleButton
          item={tabItem}
          surface={`${props.surface}-tab-context`}
          activator={props.activator}
          variant="ghost"
          type="button"
          class={cn(
            treeRowClass(props.surface),
            "text-muted-foreground hover:text-foreground aria-[current=true]:text-foreground",
          )}
          aria-label={() => text("workspaces.tab.open", { title: title(), count: paneCount() })}
          aria-current={() => (props.active() ? "true" : undefined)}
          onClick={() => props.onSelectTarget({ tabId })}
        >
          <span class={treeContentClass}>
            <span class={treeTitleClass}>
              <IdentityLabel
                id={tabId}
                fallback={fallback}
                formatTitle={(title) => navigationRowTitle(title, props.workspaceTitle())}
              />
            </span>
          </span>
        </ItemTitleButton>
        <TreeActions
          surface={props.surface}
          item={tabItem}
          title={title}
          pending={closing}
          railActions={() => (
            <CloseAction
              label={() =>
                paneCount() > 1
                  ? text("workspaces.tab.closeWithPanes", { title: title(), count: paneCount() })
                  : text("workspaces.tab.close", { title: title() })
              }
              pending={closing}
              onClose={() => props.onCloseTab(untrack(tab))}
            />
          )}
        />
      </div>
      <ul
        class="tab-panes m-0 list-none p-0"
        aria-label={() => text("workspaces.tree.panesOf", { title: title() })}
      >
        <For each={() => props.item().panes} keyBy={(pane) => pane.pane.id}>
          {(pane) => {
            const paneId = untrack(pane).pane.id;
            return (
              <PaneRow
                surface={props.surface}
                tab={tab}
                projection={props.projection}
                daemonId={props.daemonId}
                workspaceTitle={props.workspaceTitle}
                tabTitle={title}
                item={pane}
                folding={() => false}
                openTab={props.active}
                focused={() => paneId === props.focusedPaneId()}
                pending={() => activity.pending({ type: "tabClosePane", tabId, paneId })}
                onSelect={() => props.onSelectTarget({ tabId, paneId })}
                onClose={() => props.onClosePane(untrack(tab), paneId)}
              />
            );
          }}
        </For>
      </ul>
    </div>
  );
}

export function PaneRow(
  props: {
    tab: Accessor<Tab>;
    projection?: Accessor<Projection>;
    daemonId?: Accessor<string>;
    workspaceTitle: Accessor<string>;
    tabTitle: Accessor<string>;
    item: Accessor<WorkspaceTreePane>;
    focused: Accessor<boolean>;
    pending: Accessor<boolean>;
    onSelect: () => void;
    /** Progress rows show the full title above the Workspace name and age of the activity. */
    elapsed?: Accessor<string | undefined>;
  } & (
    | { surface: "sheet" }
    | {
        surface: TreeSurface;
        folding: Accessor<boolean>;
        openTab: Accessor<boolean>;
        onClose: () => void;
      }
  ),
): Child {
  const titleFor = identityTitles();
  const labels = agentLabels();
  const hostJobs = useHostJobs();
  const setHandled = outcomeHandler();
  const paneId = untrack(props.item).pane.id;
  const kind = () => paneKindLabel(props.item().pane, labels());
  const fallback = paneLabel(() => props.item().pane);
  const title = () => titleFor(paneId, fallback());
  const status = () => paneStatusText(props.item());
  const origin = computed(() => {
    const daemonId = props.daemonId?.();
    return resolvePaneOrigin(props.item().pane, {
      projection: props.projection?.(),
      jobs: daemonId ? hostJobs.jobsForDaemon(daemonId) : undefined,
      titleFor,
      labels: labels(),
    });
  });
  const name = () =>
    title() === kind()
      ? text("workspaces.tree.paneName", {
          tab: props.tabTitle(),
          position: props.item().position,
          kind: kind(),
        })
      : text("workspaces.tree.paneNameTitled", {
          tab: props.tabTitle(),
          position: props.item().position,
          kind: kind(),
          title: title(),
        });
  const pendingOutcome = computed(() => {
    const { agent } = props.item();
    return Boolean(
      agent && canSetOutcomeHandled(agent) && !agent.handled && !waitsOnBackground(agent),
    );
  });
  const iconKey = computed(() => paneIconKey(props.item().pane));
  const paneItem = (): WorkspaceItem => ({ kind: "pane", tab: props.tab(), paneId });
  const folding = () => props.surface !== "sheet" && props.folding();
  return (
    <li
      ref={foldWhile(folding, (element) => foldAway(element))}
      class="tree-pane"
      data-pane-row-id={paneId}
      data-leaving={() => (folding() ? "true" : undefined)}
      inert={() => folding() || undefined}
    >
      <div class="tree-item navigation-action-row" data-tree-surface={props.surface}>
        <ItemTitleButton
          item={paneItem}
          surface={`${props.surface}-pane-context`}
          variant="ghost"
          type="button"
          longPress={props.surface !== "sheet"}
          class={cn(
            treeRowClass(props.surface),
            "tree-row group/row text-muted-foreground hover:text-foreground data-[open-tab=true]:text-foreground data-[selected=true]:text-foreground data-attention:text-foreground",
          )}
          data-open-tab={props.surface === "sheet" ? undefined : props.openTab}
          data-selected={props.focused}
          data-attention={() => attentionKind(props.item().agent) ?? undefined}
          aria-label={() => {
            const detail = [origin()?.label, status()].filter(Boolean).join(", ");
            const item = props.surface === "sheet" ? title() : name();
            return detail
              ? text("general.action.openItemWithStatus", { name: item, status: detail })
              : text("general.action.openItem", { name: item });
          }}
          aria-description={props.elapsed}
          aria-current={() => (props.focused() ? "true" : undefined)}
          onClick={props.onSelect}
        >
          <span class={treeContentClass}>
            {() => {
              const [paneKind, provider] = splitIconKey(iconKey());
              return (
                <PaneKindIcon
                  kind={paneKind}
                  provider={provider}
                  class={cn(
                    "mr-2 size-4 flex-none text-muted-foreground group-data-[selected=true]/row:text-foreground",
                    props.elapsed && "self-start",
                  )}
                  monochrome
                />
              );
            }}
            {props.elapsed ? (
              <span class="flex min-w-0 flex-1 flex-col touch:gap-1">
                <span class="flex items-center gap-2">
                  <span class="min-w-0 flex-1 truncate">
                    <IdentityLabel
                      id={paneId}
                      fallback={fallback}
                      formatTitle={(title) => title}
                      hintSuffix={() => origin()?.label}
                    />
                  </span>
                  <span class="flex-none text-caption tabular-nums text-muted-foreground">
                    {props.elapsed}
                  </span>
                </span>
                <span class="flex items-center gap-1 text-caption text-muted-foreground">
                  <PaneAttentionWord item={props.item} />
                  {() =>
                    origin() ? (
                      <span class="flex min-w-0 flex-1 items-center gap-1">
                        <span class="min-w-0 max-w-[45%] flex-none truncate">
                          {props.workspaceTitle}
                        </span>
                        <PaneOriginCaption origin={origin} />
                      </span>
                    ) : (
                      <span class="min-w-0 flex-1 truncate">{props.workspaceTitle}</span>
                    )
                  }
                  <PaneActivity item={props.item} />
                </span>
              </span>
            ) : (
              <>
                <span class={treeTitleClass}>
                  <IdentityLabel
                    id={paneId}
                    fallback={fallback}
                    formatTitle={(title) =>
                      navigationRowTitle(title, props.workspaceTitle(), props.tabTitle())
                    }
                    hintSuffix={() => origin()?.label}
                  />
                </span>
                <PaneOriginIndicator origin={origin} />
                <PaneActivity item={props.item} />
              </>
            )}
          </span>
        </ItemTitleButton>
        <TreeActions
          surface={props.surface}
          item={paneItem}
          title={title}
          pending={props.pending}
          railActions={
            props.surface === "sheet"
              ? undefined
              : () => (
                  <>
                    {() =>
                      pendingOutcome() ? (
                        <HandleAction
                          label={() => text("general.action.markItemHandled", { name: name() })}
                          onHandle={() => setHandled(paneId, true)}
                        />
                      ) : null
                    }
                    <CloseAction
                      label={() => text("general.action.closeItem", { name: name() })}
                      pending={props.pending}
                      onClose={props.onClose}
                    />
                  </>
                )
          }
        />
      </div>
    </li>
  );
}
