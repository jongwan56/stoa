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
  File,
  FolderOpen,
  GitBranch,
  Globe,
  LoaderCircle,
  Plus,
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
import { type PaneIconKind, paneIconKey, paneKindLabel, splitIconKey } from "../pane-kind";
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
  filterWorkspaceTree,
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
  monochrome?: MaybeAccessor<boolean>;
}): Child {
  const limit = props.limit ?? 4;
  const keys = computed(() => read(props.item).panes.map((item) => paneIconKey(item.pane)), {
    equals: (a, b) => a.length === b.length && a.every((key, index) => key === b[index]),
  });
  return () => {
    const all = keys();
    const monochrome = read(props.monochrome);
    const [single = ""] = all;
    if (all.length <= 1) {
      const [kind, provider] = splitIconKey(single);
      return (
        <PaneKindIcon
          kind={kind}
          provider={provider}
          class={cn("size-4", props.class)}
          monochrome={monochrome}
        />
      );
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
              <PaneKindIcon
                kind={kind}
                provider={provider}
                class={mark ? "size-3.5" : "size-3"}
                monochrome={monochrome}
              />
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
  filteredPanes: Accessor<ReadonlySet<string> | null>;
}

export function WorkspaceTree(props: WorkspaceTreeProps): Child {
  const projection = () => read(props.projection);
  const commands = () => read(props.terminalCommands);
  const allIds = () => read(props.workspaceIds);
  const listed = computed(props.filteredPanes, {
    equals: (a, b) =>
      a === b || Boolean(a && b && a.size === b.size && [...a].every((id) => b.has(id))),
  });
  const leaving = leavingPanes(listed);
  const shown = computed(() => {
    const current = listed();
    if (!current) return null;
    const away = leaving();
    return attentionTrees(
      projection(),
      allIds(),
      commands(),
      (paneId) => current.has(paneId) || away.has(paneId),
    );
  });
  const workspaceIds = computed(
    () => {
      const trees = shown();
      return trees ? allIds().filter((id) => trees.has(id)) : allIds();
    },
    { equals: (a, b) => a.length === b.length && a.every((id, index) => id === b[index]) },
  );
  const empty = computed(() => shown() !== null && workspaceIds().length === 0);
  const tabIdsOf = (id: string) => {
    const workspace = projection().workspaces[id];
    return workspace && movedTabIds(workspace);
  };
  // A Tab dragged from a Workspace with others can start a Workspace of its own here.
  const startsWorkspace = computed(() => {
    const drag = tabDrag();
    return Boolean(
      drag && allIds().includes(drag.workspaceId) && (tabIdsOf(drag.workspaceId)?.length ?? 0) > 1,
    );
  });
  const newWorkspaceTarget = () => tabDrag()?.target?.kind === "new";
  const surface = (element: HTMLElement) =>
    onCleanup(registerTabDropSurface({ element, tabIds: (id) => untrack(() => tabIdsOf(id)) }));
  return () =>
    empty() ? (
      <p class="m-0 px-3 py-2 text-meta text-muted-foreground" role="status">
        {text("shell.attention.noProgress")}
      </p>
    ) : (
      <div ref={surface} class="workspace-tree">
        <SortableList
          portalOverlay={props.surface === "drawer"}
          ids={workspaceIds}
          direction="vertical"
          // A filtered list moves a Workspace to where the Workspace it lands on sits in the full one.
          onReorder={(id, position) => {
            const ids = untrack(workspaceIds);
            return props.onReorder(
              id,
              untrack(shown) ? untrack(allIds).indexOf(ids[position] ?? id) : position,
            );
          }}
          itemClassName={() => "workspace-row -mx-1 mb-1 px-1 last:mb-0"}
        >
          {(id, activator) => {
            const workspace = computed(() => projection().workspaces[id]);
            const shownTree = () => shown()?.get(id);
            const folding = computed(() => allLeaving(shownTree(), leaving()));
            const active = () => id === read(props.activeWorkspaceId);
            return (
              <Show when={() => Boolean(workspace())}>
                <WorkspaceNode
                  surface={props.surface}
                  workspace={() => workspace() as Workspace}
                  projection={projection}
                  shownTree={shownTree}
                  folding={folding}
                  leaving={() => (folding() ? noPanes : leaving())}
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
export function leavingPanes(
  listed: Accessor<ReadonlySet<string> | null>,
): Accessor<ReadonlySet<string>> {
  let trace = { listed: untrack(listed), leaving: noPanes };
  const expired = signal<ReadonlySet<string> | null>(null);
  const leaving = computed(() => {
    const current = listed();
    const done = expired();
    if (current !== trace.listed) {
      const next = new Set<string>();
      if (current && trace.listed) {
        for (const id of trace.leaving) if (!current.has(id)) next.add(id);
        for (const id of trace.listed) if (!current.has(id)) next.add(id);
      }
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

/** Whether every Pane a listed tree shows is leaving, so the tree's own row folds away. */
function allLeaving(tree: readonly WorkspaceTreeTab[] | undefined, leaving: ReadonlySet<string>) {
  if (!tree || leaving.size === 0) return false;
  return tree.every((item) => item.panes.every((pane) => leaving.has(pane.pane.id)));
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

/** Folds the Workspace's whole sortable item away from its heading. */
function foldAwayItem(heading: HTMLElement | null) {
  const item = heading?.parentElement ?? null;
  if (item) {
    item.dataset.leaving = "true";
    item.inert = true;
  }
  const cancel = foldAway(item);
  return () => {
    if (item) {
      delete item.dataset.leaving;
      item.inert = false;
    }
    cancel?.();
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

/** The tree each Workspace shows when only the Panes `keep` accepts are listed. */
function attentionTrees(
  projection: Projection,
  workspaceIds: readonly string[],
  terminalCommands: TerminalCommands | undefined,
  keep: (paneId: string) => boolean,
) {
  const trees = new Map<string, WorkspaceTreeTab[]>();
  for (const id of workspaceIds) {
    const workspace = projection.workspaces[id];
    if (!workspace) continue;
    const tree = filterWorkspaceTree(
      workspaceTree(
        { ...workspace, tabIds: [...movedTabIds(workspace)] },
        projection.tabs,
        projection.agentStatuses,
        terminalCommands,
      ),
      keep,
    );
    if (tree.length > 0) trees.set(id, tree);
  }
  return trees;
}

function WorkspaceNode(props: {
  surface: TreeSurface;
  workspace: Accessor<Workspace>;
  projection: Accessor<Projection>;
  /** The part of the tree to list, when not all of it. */
  shownTree: Accessor<WorkspaceTreeTab[] | undefined>;
  /** Whether the Workspace's row folds away, its last listed Pane leaving the list. */
  folding: Accessor<boolean>;
  /** The Panes leaving the list, whose rows fold away. */
  leaving: Accessor<ReadonlySet<string>>;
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
  const shown = () => props.shownTree() ?? tree();
  const shownIds = computed(() => shown().map((item) => item.tab.id), {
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
    const folding = computed(() => allLeaving([item()], props.leaving()));
    const active = () => tabId === props.activeTabId();
    return (
      <TabNode
        surface={props.surface}
        item={item}
        workspaceTitle={title}
        activator={activator}
        folding={folding}
        leaving={() => (folding() ? noPanes : props.leaving())}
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
        ref={foldWhile(props.folding, foldAwayItem)}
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
                  carried = shown().find((entry) => entry.tab.id === tabId) ?? carried;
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

const treeRowSize = "h-(--tree-row-height) min-h-(--tree-row-height) text-meta";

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
  workspaceTitle: Accessor<string>;
  activator?: SortableActivator;
  folding: Accessor<boolean>;
  leaving: Accessor<ReadonlySet<string>>;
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
    <div
      ref={foldWhile(props.folding, (element) => foldAway(element))}
      class="tree-tab"
      data-tab-id={tabId}
      data-leaving={() => (props.folding() ? "true" : undefined)}
      inert={() => props.folding() || undefined}
    >
      <div class="tree-item navigation-action-row" data-tree-surface={props.surface}>
        <ItemTitleButton
          item={tabItem}
          surface={`${props.surface}-tab-context`}
          activator={props.activator}
          variant="ghost"
          type="button"
          class={cn(treeRowClass(props.surface), "text-foreground")}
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
                workspaceTitle={props.workspaceTitle}
                tabTitle={title}
                item={pane}
                folding={() => props.leaving().has(paneId)}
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
    workspaceTitle: Accessor<string>;
    tabTitle: Accessor<string>;
    item: Accessor<WorkspaceTreePane>;
    focused: Accessor<boolean>;
    pending: Accessor<boolean>;
    onSelect: () => void;
    /** Where the Pane is, for a row listed outside its Workspace's tree; it then shows its whole title. */
    place?: Accessor<string>;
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
  const setHandled = outcomeHandler();
  const paneId = untrack(props.item).pane.id;
  const kind = () => paneKindLabel(props.item().pane, labels());
  const fallback = paneLabel(() => props.item().pane);
  const title = () => titleFor(paneId, fallback());
  const status = () => paneStatusText(props.item());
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
          class={cn(
            treeRowClass(props.surface),
            "tree-row text-muted-foreground hover:text-foreground data-[open-tab=true]:text-foreground data-[selected=true]:text-foreground",
          )}
          data-open-tab={props.surface === "sheet" ? undefined : props.openTab}
          data-selected={props.focused}
          data-waiting-on-user={() =>
            !props.focused() && attentionKind(props.item().agent) === "question" ? "" : undefined
          }
          aria-label={() => {
            const statusText = status();
            const item = props.surface === "sheet" ? title() : name();
            return statusText
              ? text("general.action.openItemWithStatus", { name: item, status: statusText })
              : text("general.action.openItem", { name: item });
          }}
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
                  class="mr-2 size-4 flex-none"
                  monochrome
                />
              );
            }}
            <span class={treeTitleClass}>
              <IdentityLabel
                id={paneId}
                fallback={fallback}
                formatTitle={(title) =>
                  props.place
                    ? title
                    : navigationRowTitle(title, props.workspaceTitle(), props.tabTitle())
                }
              />
            </span>
            {props.place ? (
              <span class="ml-2 max-w-[33%] flex-none truncate text-caption text-muted-foreground">
                {props.place}
              </span>
            ) : null}
            <PaneActivity item={props.item} />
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
