/**
 * A row of the conversation that names a tool call, a folded run of calls, a turn's summary or a
 * task list change, in one line: its icon, its label and a secondary label. Pressing it opens its
 * details below it.
 *
 * A disclosure chevron keeps its place after the labels. A running call's labels shine over
 * full-strength ink and a failed call keeps its danger glyph. A call on a file offers Open file
 * in its own column before the disclosure chevron, while pointed at or always on touch.
 * Opened details keep the wheel while they can still scroll that way. A row that cannot open only
 * names its call.
 */
import { text } from "@stoa/agent-core/i18n/text";
import {
  type Accessor,
  type Child,
  computed,
  effect,
  onCleanup,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import { cn } from "@/lib/utils";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/ui/collapsible";
import type { Icon } from "@/ui/icon";
import { ChevronRight, FileSymlink, TriangleAlert } from "@/ui/icons";
import { mediaQuery } from "@/ui/media";
import { surfaceActive } from "@/ui/surface";
import { ICON_BUTTON_GLYPH_SIZE, IconButton } from "../controls/icon-button";

/** What the row shows; it may change while the row is drawn. */
export interface BadgeState {
  label: string;
  secondaryLabel?: string;
  icon?: Icon;
  expanded: boolean;
  /** Whether pressing the row does anything. */
  interactive: boolean;
  /** Whether the row offers to open the call's file. */
  opensFile?: boolean;
  /** Whether opening the row shows `details`. */
  hasDetails?: boolean;
  loading?: boolean;
  failed?: boolean;
  /** Counted failures in the work this row summarizes. */
  failureLabel?: string;
}

export interface BadgeProps {
  state: Accessor<BadgeState>;
  onToggle?: () => void;
  onOpenFile?: () => void;
  details?: () => Child;
  /** The opened header is a lone pill over details without a frame. */
  borderlessWhenExpanded?: boolean;
  testID?: string;
}

/** The label keeps its width up to the row's, where it ends in an ellipsis; the secondary yields. */
const LABEL = "max-w-full shrink-0 truncate text-ui font-normal";
const SECONDARY = "ml-2 min-w-0 shrink truncate text-ui font-normal";

const finePointer = () => mediaQuery("(hover: hover) and (pointer: fine)")();
const reducedMotion = () => mediaQuery("(prefers-reduced-motion: reduce)")();

/** Past half a pixel a scroller still has room to move. */
const EDGE = 0.5;

function scrollsFurther(element: HTMLElement, vertical: boolean, delta: number): boolean {
  const style = getComputedStyle(element);
  if (!["auto", "scroll", "overlay"].includes(vertical ? style.overflowY : style.overflowX))
    return false;
  const room = vertical
    ? element.scrollHeight - element.clientHeight
    : element.scrollWidth - element.clientWidth;
  const at = vertical ? element.scrollTop : element.scrollLeft;
  return room > EDGE && (delta > 0 ? at < room - EDGE : at > EDGE);
}

/** Whether an element from the wheel's target up to `details` can still scroll the wheel's way. */
function wheelStaysInside(details: HTMLElement, event: WheelEvent): boolean {
  const target = event.target;
  let start: HTMLElement = details;
  if (target instanceof HTMLElement) start = target;
  else if (target instanceof Node && target.parentElement) start = target.parentElement;
  const across = event.deltaX || (event.shiftKey ? event.deltaY : 0);
  const ways: [boolean, number][] = [];
  if (Math.abs(event.deltaY) > EDGE) ways.push([true, event.deltaY]);
  if (Math.abs(across) > EDGE) ways.push([false, across]);
  return ways.some(([vertical, delta]) => {
    for (let node: HTMLElement | null = start; node; node = node.parentElement) {
      if (scrollsFurther(node, vertical, delta)) return true;
      if (node === details) break;
    }
    return false;
  });
}

function keepWheel(details: HTMLElement) {
  const listener = (event: WheelEvent) => {
    if (wheelStaysInside(details, event)) event.stopPropagation();
  };
  details.addEventListener("wheel", listener, { passive: true });
  onCleanup(() => details.removeEventListener("wheel", listener));
}

/** The band the shine shows through: clear at its edges, full across its middle fifth. */
const BAND_MASK =
  "linear-gradient(90deg, transparent 0%, rgba(0, 0, 0, 0.45) 24%, #000 40%, #000 60%, rgba(0, 0, 0, 0.45) 76%, transparent 100%)";

/** One sweep takes 1 to 2.3 seconds, longer over longer labels. */
function sweepSeconds(labels: string[]): number {
  const length = labels.reduce((sum, label) => sum + label.trim().length, 0);
  const short = length <= 12 ? 0.25 : 0;
  return Math.min(2.3, Math.max(1, 1.25 + length * 0.008 - short));
}

/**
 * A running call's shine: a white copy of its labels over them, seen through a band that sweeps
 * from before the first label to past the last. The band moves one way and the copy inside it the
 * other, by transforms alone, so the compositor draws the sweep without repainting text. Not drawn
 * on a hidden Pane or with reduced motion. The copy is hidden from assistive technology and
 * selection, so the row is read once.
 */
function Shine(props: { state: Accessor<BadgeState> }): Child {
  const shown = surfaceActive();
  const label = computed(() => props.state().label);
  const secondary = computed(() => props.state().secondaryLabel);
  const sweeping = computed(() => shown() && !reducedMotion());
  return (
    <Show when={sweeping}>
      {() => {
        let band!: HTMLDivElement;
        let copy!: HTMLDivElement;
        const seconds = computed(() => sweepSeconds([label(), secondary() ?? ""]));
        /** Sweeps once the overlay exists, measured again whenever its size changes. */
        const sweep = (overlay: HTMLDivElement) =>
          effect(() => {
            const duration = seconds() * 1000;
            if (!band.animate) return;
            let running: Animation[] = [];
            const place = () => {
              const origin = overlay.getBoundingClientRect().left;
              const texts = [...copy.querySelectorAll("[data-shimmer-text]")].map((node) =>
                node.getBoundingClientRect(),
              );
              const first = texts[0];
              const from = first ? first.left - origin : 0;
              const to = Math.max(1, ...texts.map((box) => box.right - origin));
              const width = Math.min(120, Math.max(42, (to - from) * 0.22));
              band.style.width = `${width}px`;
              copy.style.width = `${overlay.clientWidth}px`;
              for (const animation of running) animation.cancel();
              const timing = { duration, easing: "linear", iterations: Number.POSITIVE_INFINITY };
              running = [
                band.animate(
                  { transform: [`translateX(${from - width}px)`, `translateX(${to}px)`] },
                  timing,
                ),
                copy.animate(
                  { transform: [`translateX(${width - from}px)`, `translateX(${-to}px)`] },
                  timing,
                ),
              ];
              // Started together, the copy holds still on screen while the band crosses it.
              const now = document.timeline?.currentTime;
              if (now != null) for (const animation of running) animation.startTime = now;
            };
            place();
            const resize = new ResizeObserver(place);
            resize.observe(overlay);
            onCleanup(() => {
              resize.disconnect();
              for (const animation of running) animation.cancel();
            });
          });
        return (
          <div
            ref={sweep}
            aria-hidden="true"
            class="pointer-events-none absolute inset-0 select-none overflow-hidden"
          >
            <div
              ref={(element: HTMLDivElement) => {
                band = element;
              }}
              class="absolute inset-y-0 left-0 overflow-hidden will-change-transform"
              style={{ maskImage: BAND_MASK, WebkitMaskImage: BAND_MASK }}
            >
              <div
                ref={(element: HTMLDivElement) => {
                  copy = element;
                }}
                class="absolute inset-y-0 left-0 flex flex-row items-center text-white will-change-transform"
              >
                <span data-shimmer-text class={LABEL}>
                  {label}
                </span>
                <Show when={secondary}>
                  {(value) => (
                    <span data-shimmer-text class={SECONDARY}>
                      {value}
                    </span>
                  )}
                </Show>
              </div>
            </div>
          </div>
        );
      }}
    </Show>
  );
}

/**
 * The 22px slot before the labels keeps the same glyph through hover and disclosure.
 */
function Mark(props: { state: Accessor<BadgeState>; active: Accessor<boolean> }): Child {
  const { state, active } = props;
  const mark = computed(() => (state().failed ? TriangleAlert : state().icon));
  return (
    <span aria-hidden="true" class="mr-1 flex size-[22px] shrink-0 items-center justify-center">
      <Show when={mark}>
        {(glyph) => (
          <span
            class={() =>
              cn(
                "-ml-px flex",
                state().failed
                  ? "text-destructive"
                  : active() || state().loading
                    ? "text-foreground"
                    : "text-muted-foreground",
              )
            }
          >
            {() => glyph()({ size: 12 })}
          </span>
        )}
      </Show>
    </span>
  );
}

export function ExpandableBadge(props: BadgeProps): Child {
  const { state } = props;
  const hovered = signal(false);
  const expanded = computed(() => state().expanded);
  const interactive = computed(() => state().interactive);
  const active = computed(() => hovered() || expanded());
  const loading = computed(() => Boolean(state().loading));
  const secondary = computed(() => state().secondaryLabel);
  const failure = computed(() => state().failureLabel);
  const failureName = computed(() => {
    const { label, secondaryLabel, failureLabel, failed } = state();
    if (!failureLabel && !failed) return undefined;
    return [
      label,
      secondaryLabel,
      failureLabel ? `· ${failureLabel}` : text("toolCallGroup.failed"),
    ]
      .filter(Boolean)
      .join(" ");
  });
  // Nothing points at a row without a fine pointer, so there the action stays in view.
  const fileAction = computed(() => Boolean(state().opensFile) && (hovered() || !finePointer()));
  const detailsShown = computed(
    () => expanded() && Boolean(props.details) && Boolean(state().hasDetails),
  );
  /** The details, made each time they open. */
  const Details = () => props.details?.();
  const ink = (muted: boolean) => (muted ? "text-muted-foreground" : "text-foreground");

  const labels = (
    <div class="flex min-w-0 flex-1 items-center">
      <div
        class={() =>
          cn("relative flex min-w-0 items-center overflow-hidden", !failure() && "flex-1")
        }
      >
        <span class={() => cn(LABEL, ink(!loading() && !active()))}>{() => state().label}</span>
        <Show when={secondary}>
          {(value) => <span class={cn(SECONDARY, "text-foreground")}>{value}</span>}
        </Show>
        <Show when={loading}>
          <Shine state={state} />
        </Show>
      </div>
      <Show when={failure}>
        {(words) => (
          <span class="shrink-0 whitespace-pre text-ui font-normal text-destructive">
            {() => ` · ${words()}`}
          </span>
        )}
      </Show>
    </div>
  );
  const headerContent = (
    <>
      <div class="flex min-w-0 items-center overflow-hidden">
        <Mark state={state} active={active} />
        {labels}
      </div>
      <Show when={interactive}>
        <span
          aria-hidden="true"
          class={() =>
            cn(
              "col-start-3 row-start-1 flex size-4 items-center justify-center justify-self-end text-foreground transition-opacity duration-fast motion-reduce:transition-none",
              finePointer() && !active() && "opacity-0 group-focus-visible/badge:opacity-100",
            )
          }
        >
          <ChevronRight size={12} class={() => cn("scale-130", expanded() && "rotate-90")} />
        </span>
      </Show>
    </>
  );
  const headerClass = () =>
    cn(
      "col-span-full row-start-1 grid w-full grid-cols-subgrid items-center overflow-hidden rounded-md border border-transparent px-2 py-1 text-left outline-none focus-visible:shadow-focus-ring",
      expanded() && "bg-field",
      expanded() &&
        (props.borderlessWhenExpanded ? "rounded-full" : "rounded-b-none border-border"),
    );

  return (
    <Collapsible
      open={expanded}
      onOpenChange={() => untrack(() => props.onToggle?.())}
      data-testid={props.testID}
      class="-mx-[13px] flex flex-col"
      // A finger points at nothing: it only presses.
      onPointerEnter={(event: PointerEvent) => hovered.set(event.pointerType !== "touch")}
      onPointerLeave={() => hovered.set(false)}
    >
      <div
        class={() =>
          cn(
            "content-action-layout",
            fileAction() && finePointer()
              ? "grid-cols-[minmax(0,max-content)_auto_minmax(auto,1fr)]"
              : "grid-cols-[minmax(0,1fr)_auto_auto]",
          )
        }
      >
        <Show
          when={interactive}
          fallback={
            <div class={headerClass}>
              {headerContent}
              <Show when={() => state().failed}>
                <span class="sr-only">{text("toolCallGroup.failed")}</span>
              </Show>
            </div>
          }
        >
          <CollapsibleTrigger
            class={() => cn(headerClass(), "group/badge cursor-pointer active:opacity-90")}
            aria-label={failureName}
          >
            {headerContent}
          </CollapsibleTrigger>
        </Show>
        <Show when={fileAction}>
          <span
            data-content-actions=""
            class="content-action-hit-slot z-0 ml-1 touch:ml-0 flex items-center self-center"
          >
            <IconButton
              label={text("message.actions.openFile")}
              testID="tool-call-open-file"
              keepSizeOnTouch
              onPress={() => props.onOpenFile?.()}
            >
              <FileSymlink size={ICON_BUTTON_GLYPH_SIZE} />
            </IconButton>
          </span>
        </Show>
      </div>
      <Show when={detailsShown}>
        <CollapsibleContent
          ref={keepWheel}
          class={cn(
            "flex min-w-0 shrink flex-col overflow-hidden rounded-b-md cursor-auto select-text",
            !props.borderlessWhenExpanded && "border border-t-0 border-border",
          )}
        >
          <Details />
        </CollapsibleContent>
      </Show>
    </Collapsible>
  );
}
