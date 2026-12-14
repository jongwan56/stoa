/**
 * A choice among a few fixed values: a trigger showing the chosen one and a list on the menu
 * layer. The arrow keys, Home and End move through the list, typing jumps to the item that starts
 * with what was typed, Enter or Space picks, and picking or Escape closes it and gives focus back
 * to the trigger. It closes when its surface is hidden.
 */
import {
  type Accessor,
  type Child,
  createContext,
  type MaybeAccessor,
  onCleanup,
  read,
  readContext,
  Show,
  type Signal,
  signal,
  untrack,
} from "@stoa/view";
import type { JSX } from "@stoa/view/jsx-runtime";
import { cn } from "@/lib/utils";
import { Floating } from "./floating";
import { CheckIcon, ChevronDownIcon, ChevronsUpDownIcon, ChevronUpIcon } from "./icons";
import type { OpenMethod } from "./layer";
import {
  createPopup,
  type FocusOptions,
  type Popup,
  PopupProvider,
  type PopupRootProps,
  triggerProps,
  uniqueId,
} from "./popup";
import { type Align, type Anchor, measureAnchor, position, type Side } from "./position";

export interface SelectOption<Value> {
  value: Value;
  label: Child;
}

export interface SelectProps<Value> extends PopupRootProps {
  /** The chosen value; without it the select keeps its own, starting at `defaultValue`. */
  value?: MaybeAccessor<Value | null>;
  defaultValue?: Value | null;
  onValueChange?: (value: Value, event: Event) => void;
  /** The values and their labels, which the trigger shows for the chosen one. */
  items?: MaybeAccessor<readonly SelectOption<Value>[]>;
  /** Submits the chosen value with a form under this name. */
  name?: string;
  children: Child;
}

interface SelectState<Value> {
  popup: Popup;
  value: Accessor<Value | null>;
  choose(value: Value, event: Event): void;
  label(value: Value | null): Child;
  highlighted: Signal<Value | undefined>;
  values: WeakMap<Element, Value>;
  /** The list element while it is open. */
  list: Signal<HTMLElement | null>;
  /** How the trigger was last pressed; a keyboard opening keeps it, as Base UI's does. */
  pressedWith: OpenMethod | null;
}

const SelectContext = createContext<SelectState<unknown> | null>(null, "select");

function currentSelect(name: string): SelectState<unknown> {
  const state = readContext(SelectContext);
  if (!state) throw new Error(`${name} must be inside a Select`);
  return state;
}

export function Select<Value>(props: SelectProps<Value>): Child {
  const popup = createPopup(props, { closeWhenInactive: true });
  const local = signal<Value | null>(props.defaultValue ?? null);
  const value = () => (props.value === undefined ? local() : read(props.value));
  const state: SelectState<Value> = {
    popup,
    value,
    choose(next, event) {
      if (props.value === undefined) local.set(next);
      if (!Object.is(untrack(value), next)) props.onValueChange?.(next, event);
      popup.setOpen(false, "item", event);
    },
    label(current) {
      if (current === null) return null;
      const found = read(props.items ?? [])?.find((item) => Object.is(item.value, current));
      return found ? found.label : String(current);
    },
    highlighted: signal<Value | undefined>(undefined),
    values: new WeakMap(),
    list: signal<HTMLElement | null>(null),
    pressedWith: null,
  };
  return (
    <SelectContext.Provider value={state as SelectState<unknown>}>
      <PopupProvider popup={popup}>
        {props.children}
        {props.name && (
          <input
            type="hidden"
            name={props.name}
            value={() => {
              const current = value();
              return current === null ? "" : String(current);
            }}
          />
        )}
      </PopupProvider>
    </SelectContext.Provider>
  );
}

export type SelectTriggerProps = Omit<JSX.IntrinsicElements["button"], "class"> & {
  class?: string;
  size?: "sm" | "default";
  children?: Child;
};

export function SelectTrigger(props: SelectTriggerProps): Child {
  const state = currentSelect("SelectTrigger");
  const { class: className, size = "default", children, ...rest } = props;
  const {
    "aria-expanded": expanded,
    "aria-controls": _popup,
    ...trigger
  } = triggerProps(state.popup, "listbox");
  // The trigger controls the list inside the popup.
  const controls = () => (state.popup.open() ? `${state.popup.id}-list` : undefined);
  return (
    <button
      type="button"
      role="combobox"
      aria-expanded={expanded}
      aria-controls={controls}
      data-slot="select-trigger"
      data-size={size}
      data-placeholder={() => (state.value() === null ? "" : undefined)}
      {...rest}
      {...trigger}
      onPointerDown={(event) => {
        state.pressedWith =
          event.pointerType === "touch" || event.pointerType === "pen"
            ? event.pointerType
            : "mouse";
      }}
      onKeyDown={(event) => {
        if (untrack(state.popup.open)) return;
        if (["ArrowDown", "ArrowUp", "Enter", " "].includes(event.key)) {
          event.preventDefault();
          state.popup.setOpen(true, "trigger", event);
        }
      }}
      class={cn(
        "flex w-fit items-center justify-between gap-2 rounded-md border border-transparent bg-field py-2 pr-2 pl-3 text-control whitespace-nowrap touch:text-draft transition-[background-color,border-color,box-shadow] duration-standard ease-standard outline-none select-none hover:bg-field-hover focus-visible:border-focus focus-visible:shadow-focus-ring focus-visible:outline-none disabled:opacity-[var(--disabled-opacity)] aria-invalid:border-destructive aria-invalid:shadow-danger-ring aria-expanded:bg-field-hover data-placeholder:text-muted-foreground data-[size=default]:h-8 data-[size=sm]:h-7 touch:data-[size=default]:h-(--size-touch-target) data-[size=sm]:touch-hit *:data-[slot=select-value]:line-clamp-1 *:data-[slot=select-value]:flex *:data-[slot=select-value]:items-center *:data-[slot=select-value]:gap-2 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className,
      )}
    >
      {children}
      <ChevronsUpDownIcon class="pointer-events-none size-3.5 text-muted-foreground" />
    </button>
  );
}

/** The chosen value's label, or `placeholder` while nothing is chosen. */
export function SelectValue(props: { class?: string; placeholder?: Child }): Child {
  const state = currentSelect("SelectValue");
  return (
    <span data-slot="select-value" class={cn("flex flex-1 text-left", props.class)}>
      {() => {
        const current = state.value();
        return current === null ? (props.placeholder ?? null) : state.label(current);
      }}
    </span>
  );
}

export interface SelectContentProps extends FocusOptions {
  class?: string;
  side?: Side;
  align?: Align;
  sideOffset?: number;
  alignOffset?: number;
  /**
   * Opens the list over the trigger with the chosen item where the trigger shows it, as Base UI
   * does, unless it was opened by touch or the trigger sits too near the viewport's edge. Without
   * it the list opens beside the trigger.
   */
  alignItemWithTrigger?: boolean;
  children: Child;
}

/** How far from its end a scroll position still counts as there. */
const SCROLL_EDGE = 1;

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);
const maxScrollOf = (scroller: HTMLElement) =>
  Math.max(0, scroller.scrollHeight - scroller.clientHeight);

/** A scroll position, snapped to an end it is within `SCROLL_EDGE` of. */
function scrollPosition(value: number, max: number): number {
  if (max <= 0) return 0;
  const clamped = clamp(value, 0, max);
  const fromStart = clamped <= SCROLL_EDGE;
  const fromEnd = max - clamped <= SCROLL_EDGE;
  if (fromStart && fromEnd) return clamped <= max - clamped ? 0 : max;
  if (fromStart) return 0;
  if (fromEnd) return max;
  return clamped;
}

/** The popup's `max-height` in pixels, or no limit. */
function maxHeightOf(element: HTMLElement): number {
  const value = window.getComputedStyle(element).maxHeight;
  return value.endsWith("px")
    ? Number.parseFloat(value) || Number.POSITIVE_INFINITY
    : Number.POSITIVE_INFINITY;
}

/** The styles that make the list, not the popup, scroll while the list sits over its trigger. */
const ALIGNED_LIST_STYLES = {
  position: "relative",
  "max-height": "100%",
  "overflow-x": "hidden",
  "overflow-y": "auto",
  "scrollbar-width": "none",
};

/** Sets `values` on `element`'s style and returns what puts the previous ones back. */
function setStyles(element: HTMLElement, values: Record<string, string>, important = false) {
  const previous = Object.fromEntries(
    Object.keys(values).map((name) => [name, element.style.getPropertyValue(name)]),
  );
  for (const [name, value] of Object.entries(values))
    element.style.setProperty(name, value, important ? "important" : "");
  return () => {
    for (const [name, value] of Object.entries(previous))
      if (value) element.style.setProperty(name, value);
      else element.style.removeProperty(name);
  };
}

/**
 * Places the list over `trigger` so that `chosen`, the chosen item's text, sits on the text the
 * trigger shows, and scrolls the list when it runs past the viewport. Returns whether the list
 * already has all the room it can get, or null, leaving the list as it was, when the trigger is
 * within 20px of the viewport's top or bottom or the list would be shorter there than it needs:
 * the list then opens beside the trigger.
 */
function alignOverTrigger(
  positioner: HTMLElement,
  popup: HTMLElement,
  list: HTMLElement,
  trigger: HTMLElement,
  chosen: HTMLElement | null,
): boolean | null {
  // Measure the list as it rests, not part way through an opening animation.
  const restoreTransform = setStyles(
    popup,
    { transform: "none", scale: "1", translate: "0 0" },
    true,
  );
  const restorePositioner = setStyles(positioner, {
    left: positioner.style.left,
    top: positioner.style.top,
    bottom: positioner.style.bottom,
    height: positioner.style.height,
    "max-height": positioner.style.maxHeight,
    "margin-top": positioner.style.marginTop,
    "margin-bottom": positioner.style.marginBottom,
  });
  try {
    const value = trigger.querySelector<HTMLElement>('[data-slot="select-value"]');
    const positionerStyles = window.getComputedStyle(positioner);
    const popupStyles = window.getComputedStyle(popup);
    const triggerRect = trigger.getBoundingClientRect();
    const positionerRect = positioner.getBoundingClientRect();
    const scrollHeight = list.scrollHeight;
    const borderBottom = Number.parseFloat(popupStyles.borderBottomWidth) || 0;
    const marginTop = Number.parseFloat(positionerStyles.marginTop) || 10;
    const marginBottom = Number.parseFloat(positionerStyles.marginBottom) || 10;
    const minHeight = Number.parseFloat(positionerStyles.minHeight) || 100;
    const viewportHeight = document.documentElement.clientHeight - marginTop - marginBottom;
    const viewportWidth = document.documentElement.clientWidth;
    let left = triggerRect.left;
    let offsetY = 0;
    let textRect: DOMRect | null = null;
    if (chosen && value) {
      const valueRect = value.getBoundingClientRect();
      textRect = chosen.getBoundingClientRect();
      left = positionerRect.left + valueRect.left - textRect.left;
      offsetY =
        textRect.top -
        positionerRect.top +
        textRect.height / 2 -
        (valueRect.top - triggerRect.top + valueRect.height / 2);
    }
    const idealHeight = viewportHeight - triggerRect.top + offsetY + marginBottom + borderBottom;
    let height = Math.min(viewportHeight, idealHeight);
    const maxHeight = viewportHeight - marginTop - marginBottom;
    const scrollTop = idealHeight - height;
    positioner.style.left = `${Math.min(Math.max(left, 5), viewportWidth - 5 - positionerRect.width)}px`;
    positioner.style.height = `${height}px`;
    positioner.style.maxHeight = "none";
    positioner.style.marginTop = `${marginTop}px`;
    positioner.style.marginBottom = `${marginBottom}px`;
    const maxScrollTop = maxScrollOf(list);
    const fromTop = scrollTop >= maxScrollTop - SCROLL_EDGE;
    if (fromTop)
      height = Math.min(viewportHeight, positionerRect.height) - (scrollTop - maxScrollTop);
    if (
      triggerRect.top < 20 ||
      triggerRect.bottom > viewportHeight - 20 ||
      Math.ceil(height) + SCROLL_EDGE < Math.min(scrollHeight, minHeight)
    ) {
      restorePositioner();
      return null;
    }
    if (fromTop) {
      positioner.style.top =
        positionerRect.height >= maxHeight ? "0" : `${Math.max(0, viewportHeight - idealHeight)}px`;
      positioner.style.height = `${height}px`;
      list.scrollTop = maxScrollOf(list);
    } else {
      positioner.style.bottom = "0";
      list.scrollTop = scrollTop;
    }
    if (textRect && positionerRect.height > 0) {
      const y =
        ((textRect.top + textRect.height / 2 - positionerRect.top) / positionerRect.height) * 100;
      popup.style.setProperty("--transform-origin", `50% ${Math.min(Math.max(y, 0), 100)}%`);
    }
    for (const element of [positioner, popup]) {
      element.setAttribute("data-side", "none");
      element.setAttribute("data-align", "center");
    }
    return Math.max(minHeight, height) === viewportHeight || height >= maxHeightOf(popup);
  } finally {
    restoreTransform();
  }
}

/** The options' elements in the list, in order, without disabled ones. */
function optionsOf(list: HTMLElement | null): HTMLElement[] {
  if (!list) return [];
  return [...list.querySelectorAll<HTMLElement>('[role="option"]')].filter(
    (option) => option.getAttribute("aria-disabled") !== "true",
  );
}

export function SelectContent(props: SelectContentProps): Child {
  const state = currentSelect("SelectContent");
  const alignItemWithTrigger = props.alignItemWithTrigger ?? true;
  const placement = {
    side: props.side ?? "bottom",
    align: props.align ?? "center",
    sideOffset: props.sideOffset ?? 4,
    alignOffset: props.alignOffset ?? 0,
  } as const;
  /** The chosen item's text, or the first item's while nothing is chosen. */
  const chosenText = (): HTMLElement | null => {
    const list = untrack(state.list);
    const option =
      untrack(state.value) === null
        ? list?.querySelector('[role="option"]')
        : list?.querySelector('[role="option"][aria-selected="true"]');
    return (option?.firstElementChild as HTMLElement | null | undefined) ?? null;
  };
  const upArrow = signal(false);
  const downArrow = signal(false);
  /** Whether the open list sits over its trigger and scrolls inside itself. */
  const aligned = signal(false);
  let positioner: HTMLElement | null = null;
  let reachedMaxHeight = false;
  const showArrows = (scroller: HTMLElement) => {
    const max = maxScrollOf(scroller);
    const top = scrollPosition(scroller.scrollTop, max);
    upArrow.set(top > 0);
    downArrow.set(top < max);
  };
  const place = (element: HTMLElement, popup: HTMLElement, anchor: Anchor) => {
    positioner = element;
    reachedMaxHeight = false;
    const list = untrack(state.list);
    if (
      !alignItemWithTrigger ||
      (state.pressedWith ?? untrack(state.popup.openMethod)) === "touch" ||
      !(anchor instanceof HTMLElement) ||
      !list
    )
      return position(element, popup, anchor, placement);
    // Placed once the list is in the document; the pass happens before it is painted.
    element.style.position = "fixed";
    aligned.set(true);
    const unstyle = [setStyles(popup, { height: "100%" }), setStyles(list, ALIGNED_LIST_STYLES)];
    let stopped = false;
    let stop = () => {};
    const close = (event: Event) => state.popup.setOpen(false, "imperative", event);
    void measureAnchor(element, anchor, placement).then(() => {
      if (stopped) return;
      const full = alignOverTrigger(element, popup, list, anchor, chosenText());
      if (full !== null) {
        reachedMaxHeight = full;
        showArrows(list);
        // A resize would move the trigger from under the chosen item.
        window.addEventListener("resize", close);
        stop = () => window.removeEventListener("resize", close);
        return;
      }
      aligned.set(false);
      for (const restore of unstyle) restore();
      stop = position(element, popup, anchor, placement);
    });
    return () => {
      stopped = true;
      stop();
    };
  };
  /**
   * Scrolling a list that sits over its trigger first grows it toward the viewport's edge it
   * is pinned to, until it reaches the most room it has, as Base UI's does.
   */
  const scrolled = (scroller: HTMLElement) => {
    const popup = scroller.parentElement;
    const pinnedTop = positioner?.style.top === "0px";
    const pinnedBottom = positioner?.style.bottom === "0px";
    if (
      !positioner ||
      !popup ||
      reachedMaxHeight ||
      !untrack(aligned) ||
      (!pinnedTop && !pinnedBottom)
    ) {
      showArrows(scroller);
      return;
    }
    const box = positioner;
    const currentHeight = box.getBoundingClientRect().height;
    const styles = window.getComputedStyle(box);
    const maxAvailableHeight = Math.min(
      document.documentElement.clientHeight -
        Number.parseFloat(styles.marginTop) -
        Number.parseFloat(styles.marginBottom),
      maxHeightOf(popup),
    );
    const scrollTop = scroller.scrollTop;
    const maxScrollTop = maxScrollOf(scroller);
    const setHeight = (height: number) => {
      box.style.height = `${height}px`;
    };
    const diff = pinnedTop ? maxScrollTop - scrollTop : scrollTop;
    const nextHeight = Math.min(currentHeight + diff, maxAvailableHeight);
    if (diff <= SCROLL_EDGE) {
      const delta = clamp(diff, 0, maxAvailableHeight - currentHeight);
      if (delta > 0) setHeight(currentHeight + delta);
      scroller.scrollTop = pinnedTop ? maxScrollTop : 0;
      if (maxAvailableHeight - (currentHeight + delta) <= SCROLL_EDGE) reachedMaxHeight = true;
      showArrows(scroller);
      return;
    }
    let nextScrollTop: number | null = null;
    if (maxAvailableHeight - nextHeight > SCROLL_EDGE)
      nextScrollTop = pinnedTop ? Number.POSITIVE_INFINITY : 0;
    else if (pinnedBottom && scrollTop < maxScrollTop)
      nextScrollTop = scrollTop - (diff - (currentHeight + diff - maxAvailableHeight));
    const height = Math.ceil(nextHeight);
    if (height !== 0) setHeight(height);
    if (nextScrollTop !== null) {
      const target = clamp(nextScrollTop, 0, maxScrollOf(scroller));
      if (Math.abs(scroller.scrollTop - target) > SCROLL_EDGE) scroller.scrollTop = target;
    }
    if (height >= maxAvailableHeight - SCROLL_EDGE) reachedMaxHeight = true;
    showArrows(scroller);
  };
  /** An arrow at the list's end that scrolls it an item at a time while the pointer rests on it. */
  const ScrollArrow = (arrow: { direction: "up" | "down" }): Child => {
    const up = arrow.direction === "up";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let element: HTMLElement | undefined;
    onCleanup(() => clearTimeout(timer));
    const step = () => {
      timer = undefined;
      const scroller = untrack(state.list);
      if (!scroller) return;
      showArrows(scroller);
      const max = maxScrollOf(scroller);
      const top = scrollPosition(scroller.scrollTop, max);
      if (top !== scroller.scrollTop) scroller.scrollTop = top;
      if (top === (up ? 0 : max)) return;
      const items = [...scroller.querySelectorAll<HTMLElement>('[role="option"]')];
      if (items.length > 0)
        scroller.scrollTop = nextItemScroll(
          items,
          up,
          top,
          scroller.clientHeight,
          element?.offsetHeight ?? 0,
          max,
        );
      timer = setTimeout(step, 40);
    };
    return (
      <Show when={() => (up ? upArrow() : downArrow()) && aligned()}>
        <div
          data-direction={arrow.direction}
          data-visible=""
          data-side="none"
          aria-hidden="true"
          data-slot={`select-scroll-${arrow.direction}-button`}
          class={cn(
            up ? "top-0" : "bottom-0",
            "z-10 flex w-full cursor-default items-center justify-center bg-popover py-1 [&_svg:not([class*='size-'])]:size-4",
          )}
          style={{ position: "absolute" }}
          ref={(node) => {
            element = node;
          }}
          onMouseMove={(event) => {
            if ((event.movementX === 0 && event.movementY === 0) || timer !== undefined) return;
            // Scrolling by the arrow leaves no item highlighted; the list itself keeps focus.
            state.highlighted.set(undefined);
            event.currentTarget.parentElement?.focus({ preventScroll: true });
            timer = setTimeout(step, 40);
          }}
          onMouseLeave={() => {
            clearTimeout(timer);
            timer = undefined;
          }}
        >
          {up ? <ChevronUpIcon /> : <ChevronDownIcon />}
        </div>
      </Show>
    );
  };
  let typed = "";
  let typedTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(typedTimer));

  const move = (target: HTMLElement | undefined) => {
    if (!target) return;
    state.highlighted.set(state.values.get(target));
    target.focus({ preventScroll: true });
    target.scrollIntoView?.({ block: "nearest" });
  };

  const keydown = (event: KeyboardEvent) => {
    const list = event.currentTarget as HTMLElement;
    const options = optionsOf(list);
    const index = options.indexOf(document.activeElement as HTMLElement);
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        move(options[index < 0 ? 0 : Math.min(index + 1, options.length - 1)]);
        return;
      case "ArrowUp":
        event.preventDefault();
        move(options[index < 0 ? options.length - 1 : Math.max(index - 1, 0)]);
        return;
      case "Home":
        event.preventDefault();
        move(options[0]);
        return;
      case "End":
        event.preventDefault();
        move(options[options.length - 1]);
        return;
      case "Enter":
      case " ": {
        if (event.key === " " && typed) break;
        event.preventDefault();
        const current = options[index];
        if (current && state.values.has(current))
          state.choose(state.values.get(current) as unknown, event);
        return;
      }
      case "Tab":
        state.popup.setOpen(false, "focus-out", event);
        return;
    }
    if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
      clearTimeout(typedTimer);
      typed += event.key.toLowerCase();
      typedTimer = setTimeout(() => {
        typed = "";
      }, 500);
      const repeated = [...typed].every((letter) => letter === typed[0]);
      const prefix = repeated ? (typed[0] as string) : typed;
      const start = repeated ? index + 1 : Math.max(index, 0);
      const ordered = [...options.slice(start), ...options.slice(0, start)];
      move(ordered.find((option) => option.textContent?.trim().toLowerCase().startsWith(prefix)));
    }
  };

  return (
    <Floating
      popup={state.popup}
      backdrop="trigger"
      {...placement}
      place={place}
      positionerClass="isolate z-50"
      initialFocus={
        props.initialFocus ??
        (() => {
          const options = optionsOf(untrack(state.list));
          const chosen = untrack(state.value);
          return (
            options.find((option) => Object.is(state.values.get(option), chosen)) ??
            options[0] ??
            true
          );
        })
      }
      finalFocus={props.finalFocus}
    >
      {(popupProps) => (
        <div
          role="presentation"
          tabIndex={-1}
          data-slot="select-content"
          data-align-trigger={String(alignItemWithTrigger)}
          ref={popupProps.ref}
          class={cn(
            "relative isolate z-50 max-h-(--available-height) w-(--anchor-width) min-w-36 origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-xl bg-popover/90 p-1 text-popover-foreground shadow-layer-popover backdrop-blur-xl backdrop-saturate-150 duration-fast ease-standard outline-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-98 data-[align-trigger=true]:animate-none data-closed:animate-out data-closed:fade-out-0 data-closed:duration-instant",
            props.class,
          )}
        >
          <ScrollArrow direction="up" />
          <div
            role="listbox"
            id={`${state.popup.id}-list`}
            ref={(element) => {
              state.list.set(element);
              onCleanup(() => {
                state.list.set(null);
                aligned.set(false);
              });
            }}
            onScroll={(event) => scrolled(event.currentTarget)}
            onKeyDown={keydown}
          >
            {props.children}
          </div>
          <ScrollArrow direction="down" />
        </div>
      )}
    </Floating>
  );
}

export function SelectItem(props: {
  value: unknown;
  disabled?: boolean;
  class?: string;
  children: Child;
}): Child {
  const state = currentSelect("SelectItem");
  const id = uniqueId("select-item");
  const selected = () => Object.is(state.value(), props.value);
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the list's keydown picks the focused option
    <div
      id={id}
      role="option"
      tabIndex={-1}
      data-slot="select-item"
      aria-selected={() => (selected() ? "true" : "false")}
      aria-disabled={props.disabled ? "true" : undefined}
      data-disabled={props.disabled ? "" : undefined}
      data-selected={() => (selected() ? "" : undefined)}
      data-highlighted={() => (Object.is(state.highlighted(), props.value) ? "" : undefined)}
      ref={(element) => state.values.set(element, props.value)}
      onPointerMove={(event) => {
        if (props.disabled || event.pointerType === "touch") return;
        const element = event.currentTarget;
        state.highlighted.set(props.value);
        if (document.activeElement !== element) element.focus({ preventScroll: true });
      }}
      onFocus={() => state.highlighted.set(props.value)}
      onClick={(event) => {
        if (!props.disabled) state.choose(props.value, event);
      }}
      class={cn(
        "relative flex w-full cursor-default items-center gap-2 rounded-md py-1 min-h-8 touch:min-h-(--size-touch-target) pr-8 pl-2 text-control outline-hidden select-none focus:bg-interactive-hover focus:text-foreground focus:**:text-foreground data-disabled:pointer-events-none data-disabled:opacity-[var(--disabled-opacity)] [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 *:[span]:last:flex *:[span]:last:items-center *:[span]:last:gap-2",
        props.class,
      )}
    >
      <span class="flex flex-1 shrink-0 gap-2 whitespace-nowrap">{props.children}</span>
      {() =>
        selected() ? (
          <span class="pointer-events-none absolute right-2 flex size-4 items-center justify-center">
            <CheckIcon class="pointer-events-none" />
          </span>
        ) : null
      }
    </div>
  );
}

type Slotted = { class?: string; children?: Child };

export function SelectGroup(props: Slotted): Child {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a listbox groups options with role="group"
    <div role="group" data-slot="select-group" class={cn("scroll-my-1 p-1", props.class)}>
      {props.children}
    </div>
  );
}

export function SelectLabel(props: Slotted): Child {
  return (
    <div
      data-slot="select-label"
      class={cn("px-2 py-1 text-caption text-muted-foreground", props.class)}
    >
      {props.children}
    </div>
  );
}

export function SelectSeparator(props: { class?: string }): Child {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a list's separator, as Base UI drew it
    // biome-ignore lint/a11y/useFocusableInteractive: a static separator takes no focus
    <div
      // biome-ignore lint/a11y/useAriaPropsForRole: a static separator has no value
      role="separator"
      data-slot="select-separator"
      class={cn("pointer-events-none mx-2 my-1 h-px bg-border", props.class)}
    />
  );
}

/** Where to scroll for one more item to come out from under the arrow, as Base UI's arrows do. */
function nextItemScroll(
  items: HTMLElement[],
  up: boolean,
  scrollTop: number,
  clientHeight: number,
  arrowHeight: number,
  maxScrollTop: number,
): number {
  if (up) {
    let firstVisible = 0;
    const visibleTop = scrollTop + arrowHeight - SCROLL_EDGE;
    for (let i = 0; i < items.length; i += 1) {
      if ((items[i] as HTMLElement).offsetTop >= visibleTop) {
        firstVisible = i;
        break;
      }
    }
    const target = Math.max(0, firstVisible - 1);
    const item = items[target];
    return target < firstVisible && item
      ? scrollPosition(item.offsetTop - arrowHeight, maxScrollTop)
      : 0;
  }
  let lastVisible = items.length - 1;
  const visibleBottom = scrollTop + clientHeight - arrowHeight + SCROLL_EDGE;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i] as HTMLElement;
    if (item.offsetTop + item.offsetHeight > visibleBottom) {
      lastVisible = Math.max(0, i - 1);
      break;
    }
  }
  const target = Math.min(items.length - 1, lastVisible + 1);
  const item = items[target];
  return target > lastVisible && item
    ? scrollPosition(item.offsetTop + item.offsetHeight - clientHeight + arrowHeight, maxScrollTop)
    : maxScrollTop;
}
