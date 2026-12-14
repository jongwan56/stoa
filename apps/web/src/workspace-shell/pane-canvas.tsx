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
import { text } from "@/i18n/text";
import type { AgentStatusMap } from "../agent-status";
import type { LayoutNode } from "../generated/v3-mutation.schema";
import type { DaemonConnectionStatus, Tab } from "../generated/v3-server-message.schema";
import { agentLabels } from "../host-agents";
import { cn } from "../lib/utils";
import type { DesktopRelayState } from "../native-bridge";
import {
  movePaneToTarget,
  type PaneSplitHandle,
  paneIdsInLayout,
  paneLayoutRects,
  paneSplitHandles,
  resizePaneSplit,
  resizePaneSplitAtPoint,
} from "../pane-layout";
import { Button } from "../ui/button";
import { defaultDragAnnouncements, dragAccessibility } from "../ui/drag-accessibility";
import type { Versions } from "../versions";
import type { PaneCreateTarget } from "./item-commands";
import {
  keyboardDropIntent,
  PANE_DRAG_INSTRUCTIONS,
  type PaneDropIntent,
  paneAccessibleName,
  paneDropIntentAtPoint,
  paneInDirection,
} from "./pane-dnd";
import {
  keyPaneHandle,
  type PaneDragHandlers,
  pressPaneHandle,
  stopPaneDrag,
} from "./pane-drag-sensor";
import { type PaneDragActivator, PaneLeaf, type PaneLeafProps, paneIcon } from "./pane-leaf";
import type { Mutate } from "./workspace-mutations";

export interface PaneLayoutProps {
  compact: Accessor<boolean>;
  tab: Accessor<Tab>;
  daemonStatus: Accessor<DaemonConnectionStatus>;
  daemonSleeping: Accessor<boolean | undefined>;
  daemonId: Accessor<string>;
  daemonName: Accessor<string | undefined>;
  nativeBrowser?: Accessor<boolean>;
  embeddedPreview: Accessor<boolean>;
  relayCarrier: Accessor<DesktopRelayState>;
  agentStatuses: Accessor<AgentStatusMap>;
  versions?: Accessor<Versions | null>;
  focusedPaneId: Accessor<string | null>;
  onFocus: (id: string) => void;
  focusRequestPaneId: Accessor<string | null>;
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
  registerPaneDetails: PaneLeafProps["registerPaneDetails"];
  canMoveAcrossTabs: Accessor<boolean>;
  externalDropIntent: Accessor<PaneDropIntent | null>;
  onPaneDragStart: (tabId: string, paneId: string) => void;
  onPaneDragMove: (
    tabId: string,
    paneId: string,
    point: { x: number; y: number } | null,
    intent: PaneDropIntent | null,
  ) => void;
  onPaneDragFinish: (
    tabId: string,
    paneId: string,
    point: { x: number; y: number } | null,
    intent: PaneDropIntent | null,
  ) => boolean;
  onPaneDragCancel: () => void;
}

const splitHandleClass =
  "pane-resize-handle absolute z-30 min-h-0 min-w-0 touch-none rounded-none border-0 bg-transparent p-0 text-transparent shadow-none outline-none hover:bg-transparent hover:shadow-none hover:outline-none active:bg-transparent active:shadow-none active:outline-none focus-visible:border-0 focus-visible:bg-transparent focus-visible:ring-0 focus-visible:outline-none before:pointer-events-none before:absolute before:top-1/2 before:left-1/2 before:-translate-x-1/2 before:-translate-y-1/2 before:rounded-full before:opacity-0 before:transition-[opacity,scale] before:duration-standard before:ease-emphasized before:content-[''] hover:before:opacity-100 hover:before:[scale:1] active:before:opacity-100 active:before:[scale:1] focus-visible:before:opacity-100 focus-visible:before:[scale:1]";
const verticalHandleClass =
  "w-2 -translate-x-1/2 cursor-col-resize before:h-[min(144px,36%)] before:min-h-18 before:w-0.5 before:bg-[linear-gradient(to_bottom,transparent,color-mix(in_oklch,var(--focus)_24%,transparent)_24%,color-mix(in_oklch,var(--focus)_68%,transparent)_50%,color-mix(in_oklch,var(--focus)_24%,transparent)_76%,transparent)] before:[scale:1_.76]";
const horizontalHandleClass =
  "h-2 -translate-y-1/2 cursor-row-resize before:h-0.5 before:w-[min(144px,36%)] before:min-w-18 before:bg-[linear-gradient(to_right,transparent,color-mix(in_oklch,var(--focus)_24%,transparent)_24%,color-mix(in_oklch,var(--focus)_68%,transparent)_50%,color-mix(in_oklch,var(--focus)_24%,transparent)_76%,transparent)] before:[scale:.76_1]";

/** The Panes of one Tab, laid out by its split tree, with the handles that resize the splits and
 * the drag that moves a Pane by its header within the Tab, to another Tab or to a new one. */
export function PaneLayout(props: PaneLayoutProps & { layout: Accessor<LayoutNode> }): Child {
  const labels = agentLabels();
  const activePaneId = signal<string | null>(null);
  const dragPoint = signal<{ x: number; y: number } | null>(null);
  const dropIntent = signal<PaneDropIntent | null>(null);
  /** The Pane a keyboard drag is over; pointer drags find theirs under the pointer. */
  let keyboardOver: string | null = null;
  const resizeLayout = signal<LayoutNode | null>(null);
  const resizingAxis = signal<PaneSplitHandle["axis"] | null>(null);
  const renderedLayout = computed(() => resizeLayout() ?? props.layout());
  const paneOrder = computed(() => paneIdsInLayout(renderedLayout()));
  const paneRects = computed(() => paneLayoutRects(renderedLayout()));
  const splitHandles = computed(() => paneSplitHandles(renderedLayout()));
  let canvas: HTMLDivElement | undefined;
  let pointerResize: {
    pointerId: number;
    path: PaneSplitHandle["path"];
    pathKey: string;
    initialLayout: LayoutNode;
    latestLayout: LayoutNode;
  } | null = null;
  let keyboardResize: {
    pathKey: string;
    initialLayout: LayoutNode;
    latestLayout: LayoutNode;
  } | null = null;
  let dragCancelled = false;
  const a11y = dragAccessibility(PANE_DRAG_INSTRUCTIONS);
  const announcements = defaultDragAnnouncements;
  let announcedOver: string | null = null;

  effect(() => {
    if (!props.compact()) return;
    untrack(() => {
      dragCancelled = true;
      activePaneId.set(null);
      dragPoint.set(null);
      dropIntent.set(null);
      pointerResize = null;
      keyboardResize = null;
      resizeLayout.set(null);
      resizingAxis.set(null);
    });
  });
  let incomingLayout = untrack(props.layout);
  effect(() => {
    const layout = props.layout();
    if (incomingLayout === layout) return;
    incomingLayout = layout;
    if (!pointerResize && !keyboardResize) untrack(() => resizeLayout.set(null));
  });

  function movePane(sourcePaneId: string, intent: PaneDropIntent) {
    if (untrack(props.compact)) return;
    const layout = untrack(props.layout);
    const tab = untrack(props.tab);
    const nextLayout = movePaneToTarget(
      layout,
      sourcePaneId,
      intent.targetPaneId,
      intent.placement,
    );
    if (nextLayout === layout) return;
    void props.onMutate({ type: "tabResizeSplit", tabId: tab.id, layout: nextLayout }, [
      { aggregate: { type: "tab", id: tab.id }, expectedRevision: tab.revision },
    ]);
  }

  function commitResize(nextLayout: LayoutNode, initialLayout: LayoutNode) {
    if (nextLayout === initialLayout) {
      resizeLayout.set(null);
      return;
    }
    const tab = untrack(props.tab);
    void props
      .onMutate(
        { type: "tabResizeSplit", tabId: tab.id, layout: nextLayout },
        [{ aggregate: { type: "tab", id: tab.id }, expectedRevision: tab.revision }],
        true,
      )
      .catch(() => resizeLayout.set(null));
  }

  function startResize(event: PointerEvent, handle: PaneSplitHandle) {
    if (untrack(props.compact) || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    const layout = untrack(renderedLayout);
    pointerResize = {
      pointerId: event.pointerId,
      path: handle.path,
      pathKey: paneSplitPathKey(handle.path),
      initialLayout: layout,
      latestLayout: layout,
    };
    resizingAxis.set(handle.axis);
  }

  function moveResize(event: PointerEvent) {
    const interaction = pointerResize;
    if (!interaction || !canvas || event.pointerId !== interaction.pointerId) return;
    const rect = canvas.getBoundingClientRect();
    const nextLayout = resizePaneSplitAtPoint(
      interaction.initialLayout,
      interaction.path,
      { width: rect.width, height: rect.height },
      { x: event.clientX - rect.left, y: event.clientY - rect.top },
    );
    interaction.latestLayout = nextLayout;
    resizeLayout.set(nextLayout);
  }

  function finishResize(event: PointerEvent, cancelled = false) {
    const interaction = pointerResize;
    if (!interaction || event.pointerId !== interaction.pointerId) return;
    pointerResize = null;
    resizingAxis.set(null);
    const target = event.currentTarget as HTMLElement;
    if (target.hasPointerCapture(event.pointerId)) target.releasePointerCapture(event.pointerId);
    if (cancelled) {
      resizeLayout.set(null);
      return;
    }
    commitResize(interaction.latestLayout, interaction.initialLayout);
  }

  function resizeWithKeyboard(event: KeyboardEvent, handle: PaneSplitHandle) {
    const horizontal = handle.axis === "horizontal";
    const direction =
      (horizontal && event.key === "ArrowLeft") || (!horizontal && event.key === "ArrowUp")
        ? -1
        : (horizontal && event.key === "ArrowRight") || (!horizontal && event.key === "ArrowDown")
          ? 1
          : 0;
    if (direction === 0 && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    event.stopPropagation();

    const pathKey = paneSplitPathKey(handle.path);
    const interaction = keyboardResize?.pathKey === pathKey ? keyboardResize : null;
    const layout = untrack(renderedLayout);
    const initialLayout = interaction?.initialLayout ?? layout;
    const baseLayout = interaction?.latestLayout ?? layout;
    const currentRatio =
      paneSplitHandles(baseLayout).find((candidate) => paneSplitPathKey(candidate.path) === pathKey)
        ?.ratio ?? handle.ratio;
    const step = event.shiftKey ? 1_000 : 250;
    const nextRatio =
      event.key === "Home" ? 1_000 : event.key === "End" ? 9_000 : currentRatio + direction * step;
    const nextLayout = resizePaneSplit(baseLayout, handle.path, nextRatio);
    keyboardResize = { pathKey, initialLayout, latestLayout: nextLayout };
    resizingAxis.set(handle.axis);
    resizeLayout.set(nextLayout);
  }

  function finishKeyboardResize(handle: PaneSplitHandle) {
    const pathKey = paneSplitPathKey(handle.path);
    const interaction = keyboardResize;
    if (!interaction || interaction.pathKey !== pathKey) return;
    keyboardResize = null;
    resizingAxis.set(null);
    commitResize(interaction.latestLayout, interaction.initialLayout);
  }

  /** The Panes this canvas shows, by id, for a keyboard drag to move between. */
  function paneElements() {
    const rects = new Map<string, DOMRect>();
    for (const element of canvas?.querySelectorAll<HTMLElement>(":scope > [data-pane-id]") ?? []) {
      const id = element.dataset.paneId;
      if (id) rects.set(id, element.getBoundingClientRect());
    }
    return rects;
  }

  /** The Pane a pointer drag is over, for the announcements. */
  function paneUnder(point: { x: number; y: number }) {
    for (const [id, rect] of paneElements())
      if (
        point.x >= rect.left &&
        point.x <= rect.right &&
        point.y >= rect.top &&
        point.y <= rect.bottom
      )
        return id;
    return null;
  }

  function announceOver(active: string, over: string | null) {
    if (over === announcedOver) return;
    announcedOver = over;
    a11y.announce(announcements.over(active, over));
  }

  function dragHandlers(paneId: string): PaneDragHandlers {
    const tabId = () => untrack(props.tab).id;
    return {
      start(point) {
        if (untrack(props.compact)) return;
        dragCancelled = false;
        keyboardOver = paneId;
        announcedOver = paneId;
        activePaneId.set(paneId);
        dragPoint.set(point);
        dropIntent.set(null);
        a11y.announce(announcements.start(paneId));
        props.onPaneDragStart(tabId(), paneId);
      },
      move(point) {
        if (untrack(props.compact) || dragCancelled) return;
        dragPoint.set(point);
        const intent = paneDropIntentAtPoint(paneId, point);
        dropIntent.set(intent);
        announceOver(paneId, paneUnder(point));
        props.onPaneDragMove(tabId(), paneId, point, intent);
      },
      key(code) {
        if (untrack(props.compact) || dragCancelled) return false;
        const next = paneInDirection(code, keyboardOver ?? paneId, paneElements());
        if (!next) return false;
        keyboardOver = next;
        const intent = keyboardDropIntent(paneId, next);
        dropIntent.set(intent);
        announceOver(paneId, next);
        props.onPaneDragMove(tabId(), paneId, null, intent);
        return true;
      },
      end(point) {
        const over = point ? paneUnder(point) : keyboardOver;
        const intent = point
          ? paneDropIntentAtPoint(paneId, point)
          : (untrack(dropIntent) ?? (over ? keyboardDropIntent(paneId, over) : null));
        a11y.announce(announcements.end(paneId, over));
        clearDrag();
        if (dragCancelled) {
          props.onPaneDragCancel();
          return;
        }
        if (props.onPaneDragFinish(tabId(), paneId, point, intent)) return;
        if (!intent) return;
        movePane(paneId, intent);
      },
      cancel() {
        a11y.announce(announcements.cancel(paneId));
        clearDrag();
        props.onPaneDragCancel();
      },
    };
  }

  function clearDrag() {
    keyboardOver = null;
    announcedOver = null;
    activePaneId.set(null);
    dragPoint.set(null);
    dropIntent.set(null);
  }

  /** The header activator that picks a Pane up, while it can move. */
  function dragActivator(paneId: string, canMove: Accessor<boolean>): PaneDragActivator {
    const handlers = dragHandlers(paneId);
    // A drag ends with the Pane it picked up.
    onCleanup(() => stopPaneDrag(handlers));
    return {
      ref: () => undefined,
      props: {
        role: () => (canMove() ? "button" : undefined),
        tabindex: () => (canMove() ? 0 : undefined),
        "aria-disabled": () => (canMove() ? "false" : undefined),
        "aria-pressed": () => (canMove() && activePaneId() === paneId ? "true" : undefined),
        "aria-roledescription": () => (canMove() ? "draggable" : undefined),
        "aria-describedby": () => (canMove() ? a11y.describedById : undefined),
        onPointerDown: (event: PointerEvent) => {
          if (untrack(canMove)) pressPaneHandle(event, handlers);
        },
        onKeyDown: (event: KeyboardEvent) => {
          if (untrack(canMove)) keyPaneHandle(event, handlers);
        },
      },
    };
  }

  const activePane = () => {
    const id = activePaneId();
    return id ? (props.tab().panes[id] ?? null) : null;
  };

  return (
    <>
      <div
        ref={(element) => {
          canvas = element;
        }}
        class="pane-canvas relative size-full min-h-0 min-w-0 flex-1 bg-transparent data-[pane-dragging]:cursor-default data-[pane-dragging]:[&_*]:cursor-default data-[resizing]:select-none data-[resizing=horizontal]:cursor-col-resize data-[resizing=horizontal]:[&_*]:cursor-col-resize data-[resizing=vertical]:cursor-row-resize data-[resizing=vertical]:[&_*]:cursor-row-resize"
        data-pane-dragging={() => (activePaneId() ? "true" : undefined)}
        data-resizing={() => resizingAxis() ?? undefined}
      >
        <For each={paneOrder} keyBy={(id) => id}>
          {(paneId) => {
            const id = untrack(paneId);
            const pane = computed(() => props.tab().panes[id]);
            const rect = computed(() => paneRects()[id]);
            const canMove = computed(
              () => !props.compact() && (paneOrder().length > 1 || props.canMoveAcrossTabs()),
            );
            const activator = dragActivator(id, canMove);
            return (
              <Show when={() => Boolean(pane() && rect())}>
                <PaneLeaf
                  pane={() => pane() as Tab["panes"][string]}
                  compact={props.compact}
                  paneRect={() =>
                    props.compact()
                      ? { left: "0px", top: "0px", width: "100%", height: "100%" }
                      : (rect() as NonNullable<ReturnType<typeof rect>>)
                  }
                  tab={props.tab}
                  paneOrder={paneOrder}
                  activePaneId={activePaneId}
                  dropPlacement={() => {
                    const external = props.externalDropIntent();
                    if (external?.targetPaneId === id) return external.placement;
                    const intent = dropIntent();
                    return intent?.targetPaneId === id ? intent.placement : null;
                  }}
                  canMove={canMove}
                  dragActivator={activator}
                  daemonStatus={props.daemonStatus}
                  daemonSleeping={() => props.daemonSleeping() ?? false}
                  daemonId={props.daemonId}
                  daemonName={props.daemonName}
                  nativeBrowser={props.nativeBrowser}
                  relayCarrier={props.relayCarrier}
                  embeddedPreview={props.embeddedPreview}
                  agentStatus={() => props.agentStatuses()[id]}
                  versions={props.versions}
                  focusedPaneId={props.focusedPaneId}
                  onFocus={props.onFocus}
                  focusRequested={() => props.focusRequestPaneId() === id}
                  onFocusRequestHandled={props.onFocusRequestHandled}
                  onMutate={props.onMutate}
                  onCreatePane={props.onCreatePane}
                  onClosePane={props.onClosePane}
                  registerPaneDetails={props.registerPaneDetails}
                />
              </Show>
            );
          }}
        </For>
        {() =>
          props.compact() ? null : (
            <For each={splitHandles} keyBy={(handle) => paneSplitPathKey(handle.path)}>
              {(handle) => <SplitHandle handle={handle} />}
            </For>
          )
        }
      </div>
      <Show when={() => Boolean(activePane() && dragPoint())}>
        <div
          class="pane-drag-preview visible fixed z-[1000] flex max-w-[min(260px,calc(100vw-24px))] translate-x-3 translate-y-3 items-center gap-2 overflow-hidden rounded-md border border-[color-mix(in_oklch,var(--primary)_48%,var(--border))] bg-[color-mix(in_oklch,var(--surface-raised)_94%,var(--primary))] px-3 py-2 text-caption font-medium text-ellipsis whitespace-nowrap text-foreground shadow-layer-drag pointer-events-none"
          style={() => {
            const point = dragPoint();
            return point ? { left: `${point.x}px`, top: `${point.y}px` } : undefined;
          }}
          aria-hidden="true"
        >
          {() => {
            const pane = activePane();
            return pane ? paneIcon(pane) : null;
          }}
          <span>
            {() => {
              const pane = activePane();
              return pane ? paneAccessibleName(pane.id, paneOrder(), props.tab(), labels()) : "";
            }}
          </span>
        </div>
      </Show>
      {a11y.nodes}
    </>
  );

  function SplitHandle(handleProps: { handle: Accessor<PaneSplitHandle> }): Child {
    const handle = handleProps.handle;
    const orientation = () => (handle().axis === "horizontal" ? "vertical" : "horizontal");
    const percent = () => Math.round(handle().ratio / 100);
    return (
      <Button
        type="button"
        variant="ghost"
        class={() =>
          cn(
            splitHandleClass,
            orientation() === "vertical" ? verticalHandleClass : horizontalHandleClass,
          )
        }
        style={() => {
          const current = handle();
          return orientation() === "vertical"
            ? { left: current.left, top: current.top, height: current.height, cursor: "col-resize" }
            : { left: current.left, top: current.top, width: current.width, cursor: "row-resize" };
        }}
        role="separator"
        aria-label={() =>
          orientation() === "vertical"
            ? text("panes.resize.sideBySide")
            : text("panes.resize.stacked")
        }
        aria-orientation={orientation}
        aria-valuemin={10}
        aria-valuemax={90}
        aria-valuenow={percent}
        aria-valuetext={() => text("panes.resize.firstArea", { percent: percent() })}
        onPointerDown={(event) => startResize(event, untrack(handle))}
        onPointerMove={moveResize}
        onPointerUp={(event) => finishResize(event)}
        onPointerCancel={(event) => finishResize(event, true)}
        onLostPointerCapture={(event) => finishResize(event)}
        onKeyDown={(event) => resizeWithKeyboard(event, untrack(handle))}
        onKeyUp={(event) => {
          if (
            ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)
          )
            finishKeyboardResize(untrack(handle));
        }}
        onBlur={() => finishKeyboardResize(untrack(handle))}
        onClick={(event) => event.preventDefault()}
      />
    );
  }
}

function paneSplitPathKey(path: PaneSplitHandle["path"]) {
  return path.length === 0 ? "root" : path.join("-");
}
