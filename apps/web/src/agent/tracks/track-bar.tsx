/**
 * The Composer track: a row of pills floating at the bottom of the conversation viewport, each
 * opening a panel of what it counts.
 */
import { MENU_ITEM_HEIGHT } from "@stoa/agent-core/components/ui/menu/menu-geometry";
import { isNarrowWindow } from "@stoa/agent-core/constants/layout";
import { controlFit } from "@stoa/agent-core/controls-layout";
import type { PillSegment } from "@stoa/agent-core/subagents/track-presentation";
import { STATE_MARK } from "@stoa/agent-core/ui-tokens";
import {
  type Accessor,
  type Child,
  For,
  type MaybeAccessor,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";
import { revealHorizontalFocus } from "@/ui/horizontal-focus";
import { Square, TriangleAlert } from "@/ui/icons";
import { LayoutFold } from "@/ui/layout-fold";
import { pressHandlers } from "../controls/button";
import { RING_HALO, StatusRing } from "../display/status-ring";
import { Menu, MenuContent, MenuRow, MenuSeparator, MenuTrigger } from "../overlays/menu";
import { attachHiddenEdges } from "../scroll/horizontal-scroll-boundary";

/**
 * The track's row, in the Composer's 800px column. Pills float over the bottom of the conversation
 * while the space around them stays transparent and lets pointer events reach the conversation.
 * Pills that do not fit scroll sideways, fading out at any edge that hides some.
 */
export function ComposerTrackBar<T extends object>(props: {
  content: Accessor<T | null>;
  children(content: Accessor<T>): Child;
}): Child {
  return (
    <LayoutFold content={props.content} class="pointer-events-none shrink-0">
      {(content) => <TrackRow>{props.children(content)}</TrackRow>}
    </LayoutFold>
  );
}

function TrackRow(props: { children: Child }): Child {
  let content!: HTMLDivElement;
  return (
    <div class="pointer-events-none flex min-h-0 min-w-0 flex-col justify-end">
      <div
        class={() =>
          cn(
            "pointer-events-none flex min-w-0 justify-center px-4 pt-(--focus-ring-outset)",
            isNarrowWindow() ? "pb-2" : "pb-3",
          )
        }
      >
        <div class="@container pointer-events-none relative flex w-full max-w-(--container-composer) min-w-0 flex-col items-start">
          <div
            ref={(scroller: HTMLDivElement) => {
              attachHiddenEdges(scroller, content);
            }}
            data-testid="composer-track-scroll"
            onFocusIn={revealHorizontalFocus}
            class="focus-gutter scroll-edges-x pointer-events-auto max-w-[calc(100%+2*var(--focus-ring-outset))] overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            <div
              ref={(element: HTMLDivElement) => {
                content = element;
              }}
              class="flex w-max items-center gap-1"
            >
              {props.children}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

const dotInk = {
  needs_input: "bg-warning",
  failed: "bg-[var(--danger)]",
  attention: "bg-success",
  done: "bg-border",
} as const;

/** A segment's mark: the running ring, a state's dot, a warning sign, or none. */
export function ComposerTrackMark(props: Pick<PillSegment, "bucket">): Child {
  const { bucket } = props;
  if (bucket === null) return null;
  if (bucket === "warning") return <TriangleAlert size={14} class="shrink-0 text-warning" />;
  if (bucket === "running")
    return (
      <span class="inline-flex shrink-0" style={{ margin: `-${RING_HALO}px` }}>
        <StatusRing />
      </span>
    );
  const dot = `${STATE_MARK.dot}px`;
  return (
    <span
      aria-hidden="true"
      class={cn("shrink-0 rounded-full", dotInk[bucket])}
      style={{ width: dot, height: dot }}
    />
  );
}

export interface TrackPillInput {
  segments: Accessor<readonly PillSegment[]>;
  panelTitle: string;
  testID: string;
  /** The pill's name; its segments' words otherwise. */
  accessibilityLabel?: Accessor<string>;
  children: Child;
}

/**
 * A pill of the track: a 32px outline button of marked segments floating over the conversation,
 * selected while its panel is open. The panel opens above the pill, or on a compact screen as a
 * sheet under the panel's title.
 */
export function ComposerTrackPill(props: TrackPillInput): Child {
  const label = () =>
    props.accessibilityLabel?.() ??
    props.segments().reduce((words, { text }) => (words ? `${words} ${text}` : text), "");
  return (
    <Menu compactMode="sheet">
      <MenuTrigger>
        {(trigger) => (
          <Button
            {...pressHandlers({ onPress: (event) => trigger.onClick(event as MouseEvent) })}
            ref={trigger.ref}
            aria-expanded={trigger["aria-expanded"]}
            variant="outline"
            aria-label={label}
            data-testid={props.testID}
            touch="reach"
            class="h-auto min-h-8 max-w-[100cqi] rounded-full focus-visible:z-10 px-3 py-1 font-normal text-caption text-muted-foreground hover:text-foreground aria-expanded:text-foreground"
          >
            <span class="inline-flex min-w-0 shrink items-center gap-4">
              <For each={props.segments} keyBy={(segment) => segment.bucket ?? "label"}>
                {(segment, index) => (
                  <span
                    data-testid={() => `${props.testID}-segment-${index()}`}
                    class="inline-flex min-w-0 shrink items-center gap-2"
                  >
                    {() => <ComposerTrackMark bucket={segment().bucket} />}
                    <span class="truncate">{() => segment().text}</span>
                  </span>
                )}
              </For>
            </span>
          </Button>
        )}
      </MenuTrigger>
      <MenuContent
        side="top"
        align="start"
        minWidth={280}
        maxWidth={620}
        maxHeight={440}
        offset={12}
        sheetTitle={props.panelTitle}
        testID={`${props.testID}-panel`}
      >
        {props.children}
      </MenuContent>
    </Menu>
  );
}

/** Actions above a panel's rows, divided from them unless asked not to be. */
export function ComposerTrackActions(props: { children: Child; divided?: boolean }): Child {
  return [props.children, props.divided === false ? null : <MenuSeparator />];
}

export interface TrackRowInput {
  children: Child | ((state: { active: Accessor<boolean> }) => Child);
  /** Chooses the row, which makes it a menu item; without it the row is only read. */
  onPress?(): void;
  closeOnSelect?: boolean;
  disabled?: MaybeAccessor<boolean | undefined>;
  accessibilityLabel?: MaybeAccessor<string>;
  testID?: string;
}

/**
 * A row that stands for something running, with the action that stops it at the row's end. The
 * action is a row of its own for the keyboard, and the panel stays open after it.
 */
export function StoppableTrackRow(props: {
  children: Child;
  stopLabel: Accessor<string>;
  stopTestID: string;
  /** Asks to stop it; the row is drawn without the action where it cannot be. */
  onStop: Accessor<(() => Promise<void>) | undefined>;
}): Child {
  const asked = signal(false);
  const stop = () => {
    const run = untrack(props.onStop);
    if (!run || untrack(asked)) return;
    asked.set(true);
    // The Pane reports a failure, after which the action can be pressed again.
    void run().catch(() => asked.set(false));
  };
  return (
    <div class="flex min-w-0 items-center">
      <div class="min-w-0 flex-auto">{props.children}</div>
      <Show when={() => props.onStop() !== undefined}>
        <div class={() => cn("shrink-0", isNarrowWindow() && "w-14")}>
          <ComposerTrackRow
            accessibilityLabel={props.stopLabel}
            testID={props.stopTestID}
            closeOnSelect={false}
            disabled={asked}
            onPress={stop}
          >
            {({ active }) => (
              <Square
                size={12}
                class={() =>
                  cn(
                    "mx-auto shrink-0 fill-current",
                    active() ? "text-foreground" : "text-muted-foreground",
                  )
                }
              />
            )}
          </ComposerTrackRow>
        </div>
      </Show>
    </div>
  );
}

const inactive = { active: () => false };

/** A row of a pill's panel: a menu item when it can be chosen, else a line as tall as one. */
export function ComposerTrackRow(props: TrackRowInput): Child {
  const content = (state: { active: Accessor<boolean> }) =>
    typeof props.children === "function" ? props.children(state) : props.children;
  if (props.onPress)
    return (
      <MenuRow
        onSelect={props.onPress}
        closeOnSelect={props.closeOnSelect}
        disabled={props.disabled}
        accessibilityLabel={props.accessibilityLabel}
        testID={props.testID}
      >
        {content}
      </MenuRow>
    );
  const touch = () => controlFit(isNarrowWindow()) === "touch";
  return (
    <div
      class={() =>
        cn("mx-1 flex shrink-0 items-center gap-2 rounded-md px-2", touch() ? "py-2" : "py-1")
      }
      style={() => ({ "min-height": `${touch() ? MENU_ITEM_HEIGHT.xs : 32}px` })}
    >
      {content(inactive)}
    </div>
  );
}
