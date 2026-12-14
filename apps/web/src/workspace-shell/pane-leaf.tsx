import {
  type Accessor,
  type Child,
  computed,
  effect,
  For,
  onCleanup,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import type { WorkScreenTarget } from "@/agent";
import { text } from "@/i18n/text";
import { paneNotificationsMuted } from "../agent-notifications";
import { shortcutLabel, shortcutNames } from "../app-shortcuts";
import { AgentStatusIndicator } from "../components/agent-status-indicator";
import { DelayedSpinner } from "../components/delayed-spinner";
import { HandleOutcomeButton } from "../components/handle-outcome-button";
import { IdentityLabel } from "../components/identity";
import { PaneHostUpdateButton } from "../components/pane-host-update-button";
import { PaneJobsButton } from "../components/pane-jobs-button";
import { PaneNotificationsButton } from "../components/pane-notifications-button";
import { PaneServers } from "../components/pane-servers";
import { PaneCreateContextMenu, paneCreateMenuHint } from "../components/pane-split-menu";
import { RenderErrorBoundary } from "../components/render-error-boundary";
import { PaneKindIcon } from "../components/workspace-tree";
import type {
  AgentPaneStatus,
  DaemonConnectionStatus,
  Tab,
} from "../generated/v3-server-message.schema";
import { agentLabels } from "../host-agents";
import { uuidV7 } from "../ids";
import { cn } from "../lib/utils";
import type { DesktopRelayState } from "../native-bridge";
import { agentProvider, paneIconKind, paneKind, paneKindLabel, paneKindNames } from "../pane-kind";
import type { PaneDropPlacement, PaneLayoutRect } from "../pane-layout";
import { compactCwd, paneLabel } from "../pane-titles";
import { coarsePointer } from "../touch-input";
import { mutationActivity } from "../ui/app-context";
import { Hint } from "../ui/hint";
import { IconButton } from "../ui/icon-button";
import {
  BellOff,
  CircleAlert,
  Columns2,
  LoaderCircle,
  MoonStar,
  RefreshCw,
  WifiOff,
  X,
} from "../ui/icons";
import { SurfaceActivity, surfaceActive } from "../ui/surface";
import type { Versions } from "../versions";
import { ItemMenuButton, ItemTitleButton } from "./item-command-menu";
import { commandContext, type PaneCreateTarget } from "./item-commands";
import { paneSources } from "./pane-sources";
import { PaneRenderError, PaneStateView } from "./pane-state";
import { paneTools } from "./pane-tools";
import type { Mutate } from "./workspace-mutations";

const loadGitSurface = () => import("../components/git-surface");
const loadHostPreviewSurface = () => import("../components/host-preview-surface");
const loadTerminalSurface = () => import("../components/terminal-surface");
const loadAgentWorkSurface = () => import("../components/agent-work-surface");
const loadAgentSurface = () => import("../components/agent-surface");

const loaded = new Map<() => Promise<unknown>, unknown>();
const loading = new Map<() => Promise<unknown>, Promise<unknown>>();

/** Loads a surface's code once for every Pane that shows it; a failed load is tried again. */
function loadSurface<M>(load: () => Promise<M>): Promise<M> {
  let pending = loading.get(load) as Promise<M> | undefined;
  if (!pending) {
    pending = load().then(
      (module) => {
        loaded.set(load, module);
        return module;
      },
      (error: unknown) => {
        loading.delete(load);
        throw error;
      },
    );
    loading.set(load, pending);
  }
  return pending;
}

/** Loads a surface's code once; a surface already loaded draws at once. */
function Lazy<M>(props: {
  load: () => Promise<M>;
  fallback: () => Child;
  children: (module: M) => Child;
}): Child {
  const cached = loaded.get(props.load) as M | undefined;
  const module = signal<M | undefined>(cached);
  const failure = signal<{ error: unknown } | null>(null);
  if (!cached) {
    let alive = true;
    onCleanup(() => {
      alive = false;
    });
    loadSurface(props.load).then(
      (value) => {
        if (alive) module.set(value);
      },
      (error: unknown) => {
        if (alive) failure.set({ error });
      },
    );
  }
  return () => {
    const failed = failure();
    if (failed) throw failed.error;
    const current = module();
    return current ? untrack(() => props.children(current)) : untrack(props.fallback);
  };
}

/**
 * Fetches every Pane surface while the app is idle after it first paints, so opening a Pane of a
 * kind not yet shown never waits for its code. A failed prefetch is retried when the Pane opens.
 */
export function prefetchPaneSurfaces() {
  const load = () => {
    for (const surface of [
      loadTerminalSurface,
      loadAgentSurface,
      loadGitSurface,
      loadAgentWorkSurface,
    ])
      void loadSurface<unknown>(surface).catch(() => undefined);
  };
  if (typeof window.requestIdleCallback === "function")
    window.requestIdleCallback(load, { timeout: 4_000 });
  else setTimeout(load, 1_500);
}

/** The header element a Pane is picked up by, and what makes it draggable. */
export interface PaneDragActivator {
  ref: (element: HTMLElement) => void;
  props: Record<string, unknown>;
}

type Pane = Tab["panes"][string];

export interface PaneLeafProps {
  compact: Accessor<boolean>;
  pane: Accessor<Pane>;
  paneRect: Accessor<PaneLayoutRect>;
  tab: Accessor<Tab>;
  paneOrder: Accessor<string[]>;
  activePaneId: Accessor<string | null>;
  dropPlacement: Accessor<PaneDropPlacement | null>;
  canMove: Accessor<boolean>;
  dragActivator: PaneDragActivator;
  daemonStatus: Accessor<DaemonConnectionStatus>;
  daemonSleeping: Accessor<boolean>;
  daemonId: Accessor<string>;
  daemonName: Accessor<string | undefined>;
  nativeBrowser?: Accessor<boolean>;
  embeddedPreview: Accessor<boolean>;
  relayCarrier: Accessor<DesktopRelayState>;
  agentStatus: Accessor<AgentPaneStatus | undefined>;
  versions?: Accessor<Versions | null>;
  focusedPaneId: Accessor<string | null>;
  onFocus: (id: string) => void;
  focusRequested: Accessor<boolean>;
  onFocusRequestHandled: (id: string) => void;
  onMutate: Mutate;
  onCreatePane: (
    tab: Tab,
    paneId: string,
    axis?: "horizontal" | "vertical",
    target?: PaneCreateTarget,
  ) => void;
  onClosePane: (
    tab: Tab,
    paneId: string,
    throwOnFailure?: boolean,
    discard?: boolean,
  ) => Promise<void>;
  registerPaneDetails: (
    paneId: string,
    details: Accessor<{ cwd: string | null; sessionId: string | null }>,
  ) => () => void;
}

/** A Pane header action. In a Pane 260px or narrower, the actions left grow to the touch target. */
const paneControlClass =
  "text-muted-foreground hover:bg-interactive-hover hover:text-foreground active:bg-interactive-pressed [@container(max-width:260px)]:size-11";

export function PaneLeaf(props: PaneLeafProps): Child {
  const { pane, tab, compact } = props;
  const initialPane = untrack(pane);
  const paneId = initialPane.id;
  const previewPane = paneKind(initialPane) === "browser";
  const labels = agentLabels();
  const sources = paneSources();
  const openingWorkScreens = new Map<string, Promise<void>>();
  const openWorkScreen = async (target: WorkScreenTarget, cwd: string) => {
    const currentTab = untrack(tab);
    const existing = Object.values(currentTab.panes).find(
      (p) =>
        p.content.type === "work" &&
        p.content.sourcePaneId === paneId &&
        p.content.cwd === cwd &&
        JSON.stringify(p.content.target) === JSON.stringify(target),
    );
    if (existing) {
      props.onFocus(existing.id);
      return;
    }
    const key = JSON.stringify([cwd, target]);
    const pending = openingWorkScreens.get(key);
    if (pending) return pending;
    const newPaneId = uuidV7();
    const opening = props
      .onMutate(
        {
          type: "tabOpenWorkPane",
          tabId: currentTab.id,
          sourcePaneId: paneId,
          besidePaneId: paneId,
          paneId: newPaneId,
          cwd,
          target,
          ...(target.kind === "draft" && target.placement === "workspace"
            ? { newWorkspaceId: uuidV7(), newTabId: uuidV7() }
            : {}),
        },
        [{ aggregate: { type: "tab", id: currentTab.id }, expectedRevision: currentTab.revision }],
        true,
      )
      .then(() => props.onFocus(newPaneId))
      .finally(() => openingWorkScreens.delete(key));
    openingWorkScreens.set(key, opening);
    return opening;
  };
  const openChanges = () => props.onCreatePane(untrack(tab), paneId, "horizontal", "git");
  // A Root Agent's `/exit` closes its Pane, and `/clear` puts a fresh draft in its place.
  const closeAgent = () => props.onClosePane(untrack(tab), paneId, true);
  // A file Pane's Vim `:q`, `:q!`, `:wq` and `:x` close its Pane directly.
  const closeWorkPane = (options?: { discard?: boolean }) =>
    props.onClosePane(untrack(tab), paneId, false, options?.discard === true);
  const replaceAgentWithDraft = (target: WorkScreenTarget, cwd: string) => {
    const currentTab = untrack(tab);
    const newPaneId = uuidV7();
    return props
      .onMutate(
        {
          type: "tabReplaceRootAgentWithDraft",
          tabId: currentTab.id,
          paneId,
          newPaneId,
          cwd,
          target,
        },
        [{ aggregate: { type: "tab", id: currentTab.id }, expectedRevision: currentTab.revision }],
        true,
      )
      .then(() => props.onFocus(newPaneId));
  };

  const tabActive = surfaceActive();
  const activity = mutationActivity();
  const tabBusy = () => activity.busy(`tab:${tab().id}`);
  const closing = () => activity.pending({ type: "tabClosePane", tabId: tab().id, paneId });
  const splittingHorizontal = () =>
    activity.pending({
      type: "tabSplitPane",
      tabId: tab().id,
      paneId,
      newPaneId: "",
      axis: "horizontal",
      ratio: 5000,
    });
  const contentType = computed(() => pane().content.type);
  const online = () => props.daemonStatus() === "online";
  const isAgent = () => contentType() === "rootAgent" || contentType() === "subagentProjection";
  const isProjection = () => contentType() === "subagentProjection";
  const transportReady = signal(false);
  const hostReachable = computed(() => online() || (!props.daemonSleeping() && transportReady()));
  const hostLost = computed(() => !hostReachable());
  let beenOnline = false;
  const hasBeenOnline = computed(() => {
    beenOnline ||= online();
    return beenOnline;
  });
  const agentCwd = signal<string | null>(null);
  const paneCwd = () => (isAgent() ? agentCwd() : null);
  const agentSessionId = signal<string | null>(null);
  onCleanup(
    props.registerPaneDetails(paneId, () => ({ cwd: paneCwd(), sessionId: agentSessionId() })),
  );
  const visible = computed(() => !compact() || props.focusedPaneId() === paneId);
  const containerClosing = () =>
    activity.pending({ type: "tabDelete", tabId: tab().id }) ||
    activity.pending({ type: "workspaceDelete", workspaceId: tab().workspaceId });
  const contentActive = computed(
    () =>
      tabActive() && (previewPane || !hostLost()) && visible() && !closing() && !containerClosing(),
  );
  const context = commandContext();
  const tools = () => context({ kind: "pane", tab: tab(), paneId }, false);
  const agentLabel = paneLabel(pane);
  const title = () => (isProjection() ? paneKindNames.subagent : agentLabel());
  const panePosition = () => props.paneOrder().indexOf(paneId) + 1;
  const splitFocus = computed(() => {
    const focused = props.focusedPaneId();
    return !compact() && props.paneOrder().length > 1 && focused !== null
      ? props.paneOrder().includes(focused)
      : false;
  });
  const isDropTarget = () => props.dropPlacement() !== null && props.activePaneId() !== paneId;
  let element: HTMLElement | undefined;
  const paneBody = signal<HTMLDivElement | null>(null);

  effect(() => {
    if (!props.focusRequested() || !tabActive()) return;
    const body = paneBody();
    if (!body) return;
    if (compact()) {
      untrack(() => props.onFocusRequestHandled(paneId));
      return;
    }
    let frame = 0;
    const finish = () => props.onFocusRequestHandled(paneId);
    const schedule = () => {
      if (!frame) frame = window.requestAnimationFrame(focus);
    };
    const focus = () => {
      frame = 0;
      const blockingLayer = document.querySelector<HTMLElement>(
        '[role="dialog"], [role="alertdialog"], [role="menu"][data-open]',
      );
      if (blockingLayer && !blockingLayer.contains(element ?? null)) {
        schedule();
        return;
      }
      const contentTarget = body.querySelector<HTMLElement>(
        ".xterm-helper-textarea:not([disabled]), [data-testid='message-input-root'] textarea:not([disabled]), .cm-content[contenteditable='true'], .git-toolbar button:not([disabled]), [data-slot='browser-address']",
      );
      if (contentTarget && !contentTarget.closest("[inert], [hidden]")) {
        contentTarget.focus({ preventScroll: true });
        if (document.activeElement === contentTarget) {
          finish();
          return;
        }
      }
      // The Pane may be connecting or loading. Its body can take focus until the editor mounts.
      if (!body.contains(document.activeElement)) body.focus({ preventScroll: true });
    };
    const observer = new MutationObserver(schedule);
    observer.observe(body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["disabled", "inert", "hidden", "contenteditable"],
    });
    document.addEventListener("pointerdown", finish, true);
    document.addEventListener("keydown", finish, true);
    schedule();
    onCleanup(() => {
      document.removeEventListener("pointerdown", finish, true);
      document.removeEventListener("keydown", finish, true);
      observer.disconnect();
      window.cancelAnimationFrame(frame);
    });
  });

  effect(() => {
    const leave = !contentActive() || compact();
    const focused = document.activeElement;
    if (leave && focused instanceof HTMLElement && element?.contains(focused)) focused.blur();
  });

  const splitHorizontal = () => props.onCreatePane(untrack(tab), paneId, "horizontal");

  // On the desktop layout every Pane is a sheet of its own; the focused one of a split Tab carries
  // the focus ring, and a lone Pane needs none.
  const sheetClass = () =>
    compact()
      ? undefined
      : splitFocus() && props.focusedPaneId() === paneId
        ? "rounded-xl shadow-layer-pane-focus"
        : "rounded-xl shadow-layer-pane";
  const paneClass = () => {
    const placement = props.dropPlacement();
    const dropTarget = isDropTarget();
    const draggingAnyPane = props.activePaneId() !== null;
    const focused = props.focusedPaneId() === paneId;
    return cn(
      "terminal-pane group/pane absolute flex min-h-0 min-w-0 flex-col overflow-hidden bg-[var(--terminal)] text-[var(--terminal-foreground)] transition-[opacity,box-shadow] duration-fast ease-standard [container-type:inline-size]",
      (draggingAnyPane || dropTarget) &&
        "after:pointer-events-none after:absolute after:inset-0 after:z-20 after:rounded-[inherit] after:border-2 after:border-transparent after:bg-transparent after:opacity-0 after:transition-[opacity,background-color,border-color] after:duration-fast after:ease-standard after:content-['']",
      sheetClass(),
      isAgent() && "agent-pane bg-surface text-foreground",
      !visible() && "invisible pointer-events-none",
      focused && "focused",
      // Split Panes that do not take keyboard input keep their actions in; see `.pane-unfocused`.
      splitFocus() && !focused && "pane-unfocused",
      props.activePaneId() === paneId && "pane-dragging",
      dropTarget &&
        "pane-drop-target after:border-[color-mix(in_oklch,var(--primary)_82%,white)] after:bg-[color-mix(in_oklch,var(--primary)_17%,transparent)] after:opacity-100",
      dropTarget &&
        placement === "left" &&
        "pane-drop-left after:inset-[0_50%_0_0] after:rounded-r-none",
      dropTarget &&
        placement === "right" &&
        "pane-drop-right after:inset-[0_0_0_50%] after:rounded-l-none",
      dropTarget &&
        placement === "top" &&
        "pane-drop-top after:inset-[0_0_50%] after:rounded-b-none",
      dropTarget &&
        placement === "bottom" &&
        "pane-drop-bottom after:inset-[50%_0_0] after:rounded-t-none",
    );
  };

  const notificationsMuted = computed(() => paneNotificationsMuted(props.agentStatus()));
  const touch = computed(() => coarsePointer());

  return (
    <section
      ref={(node) => {
        element = node;
      }}
      data-pane-id={paneId}
      data-pane-visible={() => String(visible())}
      aria-hidden={() => String(!visible())}
      inert={() => !visible()}
      class={paneClass}
      style={() => {
        const rect = props.paneRect();
        return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
      }}
      onFocusIn={() => props.onFocus(paneId)}
      aria-label={() => `${paneKindLabel(pane(), labels())} Pane ${panePosition()}`}
    >
      <header
        class="flex min-h-9 items-center justify-between gap-2 bg-surface py-0 pr-1 pl-3 text-muted-foreground group-[.focused]/pane:text-foreground keyboard-fold pointer-coarse:min-h-11"
        hidden={compact}
      >
        <div class="flex min-w-0 flex-1 items-center">
          <ItemTitleButton
            surface="pane-header"
            item={() => ({ kind: "pane", tab: tab(), paneId })}
            activator={props.dragActivator}
            type="button"
            variant="ghost"
            class="pane-drag-handle min-h-8 min-w-0 flex-1 touch-none justify-start gap-2 rounded-md border-0 bg-transparent px-0 py-0 text-left text-meta font-medium text-inherit hover:bg-transparent active:bg-transparent disabled:cursor-default disabled:opacity-100"
            aria-label={() =>
              text(props.canMove() ? "panes.header.handleMovable" : "panes.header.handle", {
                kind: paneKindLabel(pane(), labels()),
                position: panePosition(),
              })
            }
            onClick={() => props.onFocus(paneId)}
          >
            {() => paneIcon(pane())}
            <span class="pane-title-text min-w-0">
              <IdentityLabel id={paneId} fallback={title} />
            </span>
            <Show when={() => isAgent() && tabActive() && !compact()}>
              <AgentStatusIndicator
                state={() => props.agentStatus()?.state}
                read={() => props.agentStatus()?.read}
                handled={() => props.agentStatus()?.handled}
                pendingQuestion={() => props.agentStatus()?.pendingQuestion}
                backgroundTasks={() => props.agentStatus()?.backgroundTasks}
                live
              />
            </Show>
            {() => {
              const current = paneCwd();
              return current ? (
                <Hint text={current}>
                  {(trigger) => (
                    <span
                      ref={trigger.ref}
                      class="agent-pane-cwd min-w-0 overflow-hidden font-[family-name:var(--terminal-font-family)] text-caption font-normal text-ellipsis whitespace-nowrap text-muted-foreground before:mr-2 before:text-border before:content-['·']"
                    >
                      {compactCwd(current)}
                    </span>
                  )}
                </Hint>
              ) : null;
            }}
            {() =>
              contentType() === "rootAgent" && notificationsMuted() ? (
                <span
                  class="pane-muted-title-indicator flex-none items-center text-muted-foreground"
                  aria-hidden="true"
                >
                  <BellOff class="size-3.5" />
                </span>
              ) : null
            }
          </ItemTitleButton>
        </div>
        <div class="pane-header-actions flex shrink-0 items-center">
          <PaneHostUpdateButton
            pane={pane}
            daemonId={props.daemonId}
            daemonStatus={props.daemonStatus}
            agentStatus={props.agentStatus}
            versions={props.versions ?? (() => null)}
          />
          <PaneServers
            paneId={paneId}
            host={() => {
              const id = props.daemonId();
              return contentActive() &&
                !compact() &&
                contentType() === "rootAgent" &&
                online() &&
                !props.daemonSleeping()
                ? id
                : null;
            }}
          />
          <PaneJobsButton
            daemonId={props.daemonId}
            daemonStatus={props.daemonStatus}
            daemonSleeping={props.daemonSleeping}
            paneId={paneId}
          />
          <Show when={isAgent}>
            <HandleOutcomeButton
              paneId={paneId}
              status={props.agentStatus}
              class={cn("pane-agent-action", paneControlClass)}
            />
          </Show>
          <Show when={() => contentType() === "rootAgent"}>
            <PaneNotificationsButton
              onlyWhenMuted
              paneId={paneId}
              status={props.agentStatus}
              class={cn("pane-agent-action", paneControlClass)}
            />
          </Show>
          <Show
            when={touch}
            fallback={
              <>
                <For
                  each={() => paneTools(pane(), tools().fileManager)}
                  keyBy={(tool) => tool.action}
                >
                  {(tool) => {
                    const Icon = tool().icon;
                    return (
                      <IconButton
                        label={() => tool().label}
                        tooltip={() => tool().description ?? tool().label}
                        class={cn(
                          tool().action === "search" ? "pane-search-action" : "pane-file-action",
                          paneControlClass,
                        )}
                        onClick={() => tools().runTool(paneId, tool().action)}
                      >
                        <Icon />
                      </IconButton>
                    );
                  }}
                </For>
                <PaneCreateContextMenu
                  daemonId={props.daemonId}
                  nativeBrowser={props.nativeBrowser}
                  onSelect={(target) =>
                    props.onCreatePane(untrack(tab), paneId, "horizontal", target)
                  }
                >
                  {(trigger) => (
                    <IconButton
                      {...trigger}
                      label={shortcutNames.splitHorizontal}
                      disabled={tabBusy}
                      aria-busy={() => String(splittingHorizontal())}
                      shortcut={shortcutLabel("splitHorizontal")}
                      tooltipDetail={paneCreateMenuHint}
                      class={cn("pane-split-action", paneControlClass)}
                      onClick={splitHorizontal}
                    >
                      {() =>
                        splittingHorizontal() ? <LoaderCircle class="animate-spin" /> : <Columns2 />
                      }
                    </IconButton>
                  )}
                </PaneCreateContextMenu>
                <ItemMenuButton
                  item={() => ({ kind: "pane", tab: tab(), paneId })}
                  label={() =>
                    text("panes.header.menu", {
                      kind: paneKindLabel(pane(), labels()),
                      position: panePosition(),
                    })
                  }
                  surface="pane-header-menu"
                  horizontalIcon
                  class={cn("pane-menu-action", paneControlClass)}
                />
                <IconButton
                  label={shortcutNames.closePane}
                  disabled={closing}
                  aria-busy={() => String(closing())}
                  shortcut={shortcutLabel("closePane")}
                  class={paneControlClass}
                  onClick={() => props.onClosePane(untrack(tab), paneId)}
                >
                  {() => (closing() ? <LoaderCircle class="animate-spin" /> : <X />)}
                </IconButton>
              </>
            }
          >
            <ItemMenuButton
              item={() => ({ kind: "pane", tab: tab(), paneId })}
              label={() =>
                text("panes.header.menu", {
                  kind: paneKindLabel(pane(), labels()),
                  position: panePosition(),
                })
              }
              surface="pane-header-menu"
              horizontalIcon
              pending={closing}
              class={cn("pane-menu-action", paneControlClass)}
            />
          </Show>
        </div>
      </header>
      <div
        ref={paneBody.set}
        class="relative flex min-h-0 min-w-0 flex-1 focus-visible:outline-none"
        tabIndex={-1}
        data-pane-body=""
      >
        {() => {
          const kind = contentType();
          const usesRelay =
            kind === "terminal" ||
            kind === "rootAgent" ||
            kind === "subagentProjection" ||
            kind === "work";
          const carrier = usesRelay ? props.relayCarrier() : "ready";
          if (carrier === "checking") {
            return untrack(() => (
              <DelayedSpinner class="flex-1" label={text("shell.update.checkingVersion")} />
            ));
          }
          if (carrier === "updateRequired") {
            return untrack(() => (
              <PaneStateView
                agent={kind !== "terminal"}
                tone="warning"
                icon={CircleAlert}
                title={text("shell.update.required")}
                description={text("shell.update.requiredInSettings")}
                role="status"
              />
            ));
          }
          return untrack(() => (
            <>
              <Show when={previewPane ? true : hasBeenOnline}>
                <SurfaceActivity.Provider value={contentActive}>
                  <div
                    class="pane-content flex min-h-0 min-w-0 flex-1"
                    inert={() => !contentActive()}
                  >
                    {/* A surface that fails to render takes only its own Pane down. */}
                    <RenderErrorBoundary
                      scope="pane"
                      surface={contentType}
                      resetKey={() => `${paneId}:${contentType()}`}
                      fallback={(error, retry) => (
                        <PaneRenderError
                          agent={isAgent() || contentType() === "git" || contentType() === "work"}
                          error={error}
                          onRetry={retry}
                        />
                      )}
                    >
                      {() => {
                        const kind = contentType();
                        return untrack(() => <Surface kind={kind} />);
                      }}
                    </RenderErrorBoundary>
                  </div>
                </SurfaceActivity.Provider>
              </Show>
              <Show when={previewPane ? false : hostLost}>
                <PaneConnectionState
                  agent={isAgent}
                  status={props.daemonStatus}
                  sleeping={props.daemonSleeping}
                />
              </Show>
            </>
          ));
        }}
      </div>
    </section>
  );

  /** The Pane's content for its current kind; a new kind replaces it. */
  function Surface(surfaceProps: { kind: Pane["content"]["type"] }): Child {
    const kind = surfaceProps.kind;
    const fallback = () => (
      <DelayedSpinner
        class={cn(
          "flex-1",
          kind === "git" || kind === "work" || kind === "browser"
            ? "bg-surface"
            : "bg-[var(--terminal)]",
        )}
        label={text("panes.opening", { kind: paneKindLabel(untrack(pane), untrack(labels)) })}
      />
    );
    const focused = () => props.focusedPaneId() === paneId;
    if (kind === "git")
      return (
        <Lazy load={loadGitSurface} fallback={fallback}>
          {(module) =>
            module.GitSurface({
              paneId,
              path: () => {
                const content = pane().content;
                return content.type === "git" ? content.path : "";
              },
              load: sources.git,
            })
          }
        </Lazy>
      );
    if (kind === "browser") {
      const content = untrack(pane).content;
      if (content.type !== "browser" || !content.hostPreview) return null;
      return (
        <Lazy load={loadHostPreviewSurface} fallback={fallback}>
          {(module) =>
            module.HostPreviewSurface({
              address: content.url,
              paneId,
              daemonId: props.daemonId,
              hostName: props.daemonName,
              online,
              embedded: props.embeddedPreview,
              onNativeFocus: () => props.onFocus(paneId),
            })
          }
        </Lazy>
      );
    }
    if (kind === "work")
      return (
        <Lazy load={loadAgentWorkSurface} fallback={fallback}>
          {(module) => {
            // A work Pane's place and provider stay; what it shows follows its content.
            const content = computed(() => {
              const current = pane().content;
              return current.type === "work" ? current : null;
            });
            const where = computed(() => {
              const current = content();
              return current ? `${current.provider}\n${current.cwd}` : null;
            });
            return () => {
              if (!where()) return null;
              return untrack(() => {
                const first = content() as NonNullable<ReturnType<typeof content>>;
                return module.AgentWorkSurface({
                  paneId,
                  daemonId: props.daemonId,
                  provider: first.provider,
                  cwd: first.cwd,
                  target: () => (content()?.target ?? first.target) as WorkScreenTarget,
                  focused,
                  embeddedPreview: props.embeddedPreview,
                  onNativeFocus: () => props.onFocus(paneId),
                  hostName: props.daemonName,
                  onOpen: openWorkScreen,
                  onClose: closeWorkPane,
                  onOpenChanges: openChanges,
                  onConnectionChange: transportReady.set,
                });
              });
            };
          }}
        </Lazy>
      );
    if (kind === "rootAgent" || kind === "subagentProjection")
      return (
        <Lazy load={loadAgentSurface} fallback={fallback}>
          {(module) => {
            // The same agent keeps its surface; another provider or subagent draws it afresh.
            const agent = computed(() => {
              const current = pane();
              const content = current.content;
              return JSON.stringify([
                agentProvider(current),
                content.type,
                content.type === "subagentProjection" ? content.providerSubagentId : null,
                content.type === "subagentProjection" ? content.parentPaneId : null,
              ]);
            });
            return () => {
              agent();
              return untrack(() => agentSurface(module));
            };
          }}
        </Lazy>
      );
    function agentSurface(module: typeof import("../components/agent-surface")): Child {
      const current = untrack(pane);
      const content = current.content;
      const root = content.type === "rootAgent";
      return module.AgentSurface({
        daemonId: props.daemonId,
        paneId,
        provider: agentProvider(current),
        notificationCursor: () => props.agentStatus()?.notificationCursor,
        focused,
        hostName: props.daemonName,
        onOpenWorkScreen: openWorkScreen,
        onOpenChanges: openChanges,
        onClose: root ? closeAgent : undefined,
        onReplaceWithDraft: root ? replaceAgentWithDraft : undefined,
        subagentId: content.type === "subagentProjection" ? content.providerSubagentId : undefined,
        parentPaneId: content.type === "subagentProjection" ? content.parentPaneId : undefined,
        onCwdChange: agentCwd.set,
        onSessionIdChange: root ? agentSessionId.set : undefined,
        onConnectionChange: transportReady.set,
        connectSocket: sources.agentSocket,
      });
    }
    return (
      <Lazy load={loadTerminalSurface} fallback={fallback}>
        {(module) =>
          module.TerminalSurface({
            paneId,
            daemonId: props.daemonId,
            focused: () => !(splitFocus() && props.focusedPaneId() !== paneId),
            onConnectionChange: (ready) => transportReady.set(ready),
            source: sources.terminal?.(paneId),
          })
        }
      </Lazy>
    );
  }
}

function PaneConnectionState(props: {
  agent: Accessor<boolean>;
  status: Accessor<DaemonConnectionStatus>;
  sleeping: Accessor<boolean>;
}): Child {
  const state = computed(() =>
    props.sleeping()
      ? {
          key: "sleeping",
          title: text("panes.host.sleepingTitle"),
          description: text("panes.host.sleepingDescription"),
          icon: MoonStar,
          tone: "quiet" as const,
        }
      : props.status() === "reconnecting"
        ? {
            key: "reconnecting",
            title: text("panes.host.reconnectingTitle"),
            description: text("panes.host.reconnectingDescription"),
            icon: RefreshCw,
            tone: "progress" as const,
          }
        : {
            key: "offline",
            title: text("panes.host.offlineTitle"),
            description: text("panes.host.offlineDescription"),
            icon: WifiOff,
            tone: "quiet" as const,
          },
  );
  // Each state draws afresh.
  return () => {
    const current = state();
    const agent = props.agent();
    return untrack(() => (
      <PaneStateView
        agent={agent}
        tone={current.tone}
        icon={current.icon}
        spin={current.key === "reconnecting"}
        title={current.title}
        description={current.description}
        data-pane-connection-state={current.key}
        role="status"
        aria-live="polite"
        aria-atomic="true"
      />
    ));
  };
}

export function paneIcon(pane: Pane): Child {
  return (
    <PaneKindIcon kind={paneIconKind(pane)} provider={agentProvider(pane)} class="size-[15px]" />
  );
}
