/**
 * The Composer's `/` and `@` suggestions, drawn above the field in the Pane's floating layer, as
 * wide as the field and no taller than the room above it. A row shows the option's mark, its name
 * with the matched characters marked, what a command takes (on wide layouts), a description and
 * whose it is; the keyboard's choice is filled and kept in view. In place of rows the list says it
 * is loading, found nothing, or failed, with a retry. A new set of results rests by the field, at
 * the list's end.
 */
import { getScrollOffsetToRevealItem } from "@stoa/agent-core/components/ui/scroll-reveal";
import { isNarrowWindow } from "@stoa/agent-core/constants/layout";
import { text } from "@stoa/agent-core/i18n/text";
import type {
  SuggestionIcon,
  SuggestionOption,
  SuggestionStatus,
} from "@stoa/agent-core/suggestion-options";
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
import { cn } from "@/lib/utils";
import { Button as StoaButton } from "@/ui/button";
import type { Icon } from "@/ui/icon";
import {
  Archive,
  CircleAlert,
  File,
  Folder,
  Puzzle,
  RotateCw,
  Sparkles,
  SquarePen,
  SquareSlash,
} from "@/ui/icons";
import { surfaceActive } from "@/ui/surface";
import { Button, pressHandlers } from "../controls/button";
import { HighlightedText } from "../display/highlighted-text";
import { LoadingSpinner } from "../display/loading-spinner";
import { StatusBadge } from "../display/status-badge";
import { FloatingPanelPortal } from "../overlays/floating-panel-portal";

const MARKS: Record<SuggestionIcon, Icon> = {
  command: SquareSlash,
  skill: Sparkles,
  plugin: Puzzle,
  archive: Archive,
  "new-draft": SquarePen,
  file: File,
  directory: Folder,
};

const MARK_SIZE = 14;
const TALLEST = 220;
/** One whole row (36), the list's padding (8) and its border (2). */
const SHORTEST = 46;
/** The gap between the list and its field. */
const GAP = 12;

/** Agents decorate some names and descriptions with a bolt; the list leaves it out. */
function withoutBolt(value: string | undefined): string | undefined {
  const cleaned = value?.replace(/⚡|️/gu, "").trim();
  return cleaned ? cleaned : undefined;
}

/** The 16px box a mark sits in at a row's start. */
function Mark(props: { children: Child }): Child {
  return (
    <span class="flex w-4 shrink-0 items-center justify-center text-muted-foreground">
      {props.children}
    </span>
  );
}

function OptionRow(props: {
  option: Accessor<SuggestionOption>;
  selected: Accessor<boolean>;
  choose(option: SuggestionOption): void;
}): Child {
  const shown = computed(() => {
    const option = props.option();
    const label = withoutBolt(option.label) ?? option.label;
    return {
      option,
      label,
      description: withoutBolt(option.description),
      hint: isNarrowWindow() ? undefined : withoutBolt(option.argumentHint),
      // Matches point into the name as given; a cleaned name drops them.
      matches: label === option.label ? option.matched : undefined,
    };
  });
  return (
    <StoaButton
      {...pressHandlers({ onPress: () => props.choose(untrack(props.option)) })}
      variant="ghost"
      // The name and what it does; the hint and tag repeat what the name says.
      aria-label={() => {
        const { label, description } = shown();
        return description ? `${label}, ${description}` : label;
      }}
      class={() =>
        cn(
          "h-auto min-h-9 touch:min-h-(--size-touch-target) w-full justify-start gap-2 rounded-none px-3 py-2 font-normal",
          props.selected() && "bg-interactive-selected",
        )
      }
    >
      {() => {
        const { option, label, description, hint, matches } = shown();
        const Glyph = MARKS[option.icon];
        return [
          <Mark>
            <Glyph size={MARK_SIZE} />
          </Mark>,
          <HighlightedText text={label} ranges={matches} />,
          hint ? (
            <span class="max-w-[30%] shrink-0 truncate font-mono text-meta text-muted-foreground">
              {hint}
            </span>
          ) : null,
          <span class="min-w-0 flex-1 truncate text-left text-meta text-muted-foreground">
            {description ?? ""}
          </span>,
          option.tag ? <StatusBadge label={option.tag} /> : null,
        ];
      }}
    </StoaButton>
  );
}

function StatusRow(props: { status: SuggestionStatus }): Child {
  const { status } = props;
  if (status.kind === "error")
    return (
      <div
        class="flex min-h-11 items-center gap-2 px-3 py-2"
        data-testid="composer-autocomplete-error"
      >
        <Mark>
          <CircleAlert size={MARK_SIZE} />
        </Mark>
        <div class="flex min-w-0 flex-1 flex-col gap-1">
          <span class="line-clamp-2 text-meta text-foreground">{status.title}</span>
          {status.reason ? (
            <span class="line-clamp-2 text-meta text-muted-foreground">{status.reason}</span>
          ) : null}
        </div>
        {status.retry ? (
          <Button
            variant="secondary"
            size="sm"
            leftIcon={(size) => <RotateCw size={size} />}
            onPress={status.retry}
          >
            {text("common.actions.retry")}
          </Button>
        ) : null}
      </div>
    );
  return (
    <div
      class="flex min-h-11 items-center gap-2 px-3 py-2"
      data-testid={status.kind === "loading" ? "composer-autocomplete-loading" : undefined}
    >
      {status.kind === "loading" ? (
        <Mark>
          <LoadingSpinner size={MARK_SIZE} color="currentColor" />
        </Mark>
      ) : null}
      <span class="line-clamp-2 flex-1 text-meta text-muted-foreground">{status.message}</span>
    </div>
  );
}

export interface SuggestionList {
  options: Accessor<readonly SuggestionOption[]>;
  selectedIndex: Accessor<number>;
  status: Accessor<SuggestionStatus | null>;
  choose(option: SuggestionOption): void;
}

/** The list itself: its rows, or what it shows instead. */
function SuggestionRows(props: SuggestionList): Child {
  const status = computed(
    (): SuggestionStatus | null =>
      props.status() ??
      (props.options().length === 0
        ? { kind: "empty", message: text("common.empty.noResults") }
        : null),
  );
  let scroller: HTMLElement | null = null;
  const reveal = () => {
    const index = untrack(props.selectedIndex);
    const row = scroller?.children[index] as HTMLElement | undefined;
    if (!scroller || index < 0 || !row) return;
    const offset = getScrollOffsetToRevealItem({
      currentOffset: scroller.scrollTop,
      viewportHeight: scroller.clientHeight,
      itemTop: row.offsetTop,
      itemHeight: row.offsetHeight,
    });
    if (Math.abs(offset - scroller.scrollTop) >= 1) scroller.scrollTop = offset;
  };

  // Each keystroke can hand over the same results again; only a new set rests by the field, so a
  // list the user scrolled stays where it is.
  const resultSet = computed(() =>
    props
      .options()
      .map((option) => option.id)
      .join("\u0000"),
  );
  effect(() => {
    if (!resultSet()) return;
    const toEnd = () => {
      if (scroller) scroller.scrollTop = scroller.scrollHeight;
    };
    queueMicrotask(toEnd);
    const frame = requestAnimationFrame(toEnd);
    onCleanup(() => cancelAnimationFrame(frame));
  });
  effect(() => {
    props.selectedIndex();
    props.options().length;
    const frame = requestAnimationFrame(reveal);
    onCleanup(() => cancelAnimationFrame(frame));
  });

  return (
    <div
      class="flex shrink flex-col overflow-hidden rounded-xl bg-popover shadow-layer-popover"
      style={{ "max-height": `${TALLEST}px`, "min-height": `${SHORTEST}px` }}
    >
      {() => {
        const shown = status();
        if (shown) return untrack(() => <StatusRow status={shown} />);
        return untrack(() => (
          <div
            ref={(element) => {
              scroller = element;
              // A list made shorter (the field grew, the window shrank) keeps the choice in view:
              // Enter still takes it.
              const observer = new ResizeObserver(reveal);
              observer.observe(element);
              onCleanup(() => {
                observer.disconnect();
                if (scroller === element) scroller = null;
              });
            }}
            class="min-h-0 shrink overflow-y-auto py-1"
          >
            <For each={props.options} keyBy={(option) => option.id}>
              {(option, index) => (
                <OptionRow
                  option={option}
                  selected={() => index() === props.selectedIndex()}
                  choose={props.choose}
                />
              )}
            </For>
          </div>
        ));
      }}
    </div>
  );
}

/** The window's top safe-area inset. */
function safeAreaTop(): number {
  const probe = document.createElement("div");
  probe.style.cssText =
    "position:fixed;top:0;left:0;visibility:hidden;pointer-events:none;padding-top:env(safe-area-inset-top)";
  document.body.append(probe);
  const inset = Number.parseFloat(getComputedStyle(probe).paddingTop) || 0;
  probe.remove();
  return inset;
}

interface Placement {
  left: number;
  width: number;
  bottom: number;
  maxHeight: number;
}

/**
 * Places the list above `anchor` in the floating layer it is drawn in. The field grows as its text
 * wraps and the window resizes; ResizeObserver callbacks run after layout and before paint, so the
 * list follows the field within the same frame. It is hidden until first placed.
 */
function Placed(props: { anchor: () => HTMLElement; children: Child }): Child {
  const placement = signal<Placement | null>(null);
  const safeTop = safeAreaTop();
  let frame: HTMLElement | null = null;
  let stop: (() => void) | undefined;
  let gone = false;
  onCleanup(() => {
    gone = true;
    stop?.();
  });
  // By then the frame is in its layer.
  queueMicrotask(() => {
    const layer = frame?.parentElement;
    if (gone || !layer) return;
    const anchor = props.anchor();
    const place = () => {
      const field = anchor.getBoundingClientRect();
      const host = layer.getBoundingClientRect();
      const y = field.top - host.top;
      placement.set({
        left: field.left - host.left,
        width: field.width,
        bottom: host.height - y + GAP,
        maxHeight: Math.max(0, y - safeTop - GAP * 2),
      });
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(anchor);
    observer.observe(layer);
    window.addEventListener("resize", place);
    stop = () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
    };
  });
  return (
    <div
      ref={(element) => {
        frame = element;
      }}
      class="flex flex-col"
      style={() => {
        const at = placement();
        if (!at) return { position: "absolute", visibility: "hidden" };
        return {
          position: "absolute",
          left: `${at.left}px`,
          width: `${at.width}px`,
          bottom: `${at.bottom}px`,
          "max-height": `${at.maxHeight}px`,
        };
      }}
      data-testid="composer-autocomplete-popover"
    >
      {props.children}
    </div>
  );
}

/**
 * Wraps the field the suggestions are for and draws the list above it while `visible`. The list
 * shows once it has a choice to fill, so its first frame never lacks one, and closes while its
 * Pane is hidden.
 */
export function SuggestionPopover(
  props: SuggestionList & {
    visible: Accessor<boolean>;
    class: Accessor<string>;
    children: Child;
  },
): Child {
  const active = surfaceActive();
  const shown = computed(
    () =>
      active() && props.visible() && (props.options().length === 0 || props.selectedIndex() >= 0),
  );
  let anchor!: HTMLElement;
  return (
    <div
      ref={(element) => {
        anchor = element;
      }}
      class={props.class}
    >
      {props.children}
      <Show when={shown}>
        <FloatingPanelPortal>
          <Placed anchor={() => anchor}>
            <SuggestionRows
              options={props.options}
              selectedIndex={props.selectedIndex}
              status={props.status}
              choose={props.choose}
            />
          </Placed>
        </FloatingPanelPortal>
      </Show>
    </div>
  );
}
