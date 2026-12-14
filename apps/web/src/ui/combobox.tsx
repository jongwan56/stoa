/**
 * A filterable list of choices on Stoa's list overlay. Its input filters the list and moves
 * through it with the arrow keys; Enter picks the highlighted item, which is the chosen one as the
 * list opens and the first match while the user types. The input sits on the trigger's field or,
 * as a searchable select, inside the popup. With `inline` the list draws in place, such as inside
 * a Drawer, and takes no layer of its own. It closes when its surface is hidden.
 */
import {
  type Accessor,
  type Child,
  computed,
  createContext,
  effect,
  For,
  type MaybeAccessor,
  onCleanup,
  read,
  readContext,
  type Signal,
  signal,
  untrack,
} from "@stoa/view";
import type { JSX } from "@stoa/view/jsx-runtime";
import { text } from "@/i18n/text";
import { cn } from "@/lib/utils";
import { Floating } from "./floating";
import { CheckIcon, ChevronsUpDownIcon } from "./icons";
import { inputClass } from "./input";
import {
  createPopup,
  type FocusOptions,
  type OpenChangeDetails,
  type Popup,
  PopupProvider,
  type PopupRootProps,
  triggerProps,
  uniqueId,
} from "./popup";
import type { Align, Anchor, Side } from "./position";

export interface ComboboxValueDetails {
  event: Event;
}

export interface ComboboxProps<Value> extends PopupRootProps {
  /** Every value the list offers, for a list drawn from data (`ComboboxList`'s render function). */
  items?: MaybeAccessor<readonly Value[]>;
  /** The values left after the caller's own filtering; otherwise `items` filtered by the input. */
  filteredItems?: MaybeAccessor<readonly Value[]>;
  /** The text an item is filtered by and the trigger shows. */
  itemToStringLabel?: (value: Value) => string;
  /** The chosen value; without it the combobox keeps its own, starting at `defaultValue`. */
  value?: MaybeAccessor<Value | null>;
  defaultValue?: Value | null;
  onValueChange?: (value: Value, details: ComboboxValueDetails) => void;
  /** The input's text; without it the combobox keeps its own, emptied whenever the list closes. */
  inputValue?: MaybeAccessor<string>;
  onInputValueChange?: (value: string) => void;
  /** Highlights the first match while the user types and the first item when nothing is chosen. */
  autoHighlight?: boolean;
  /** Holds focus in the list and keeps the rest out of reach while it is open. */
  modal?: boolean;
  /** Draws the list in place, always shown, without a popup. */
  inline?: boolean;
  children: Child;
}

interface ComboboxState<Value> {
  popup: Popup;
  inline: boolean;
  modal: boolean;
  /** Whether the list is shown: open, or always when inline. */
  listed: Accessor<boolean>;
  value: Accessor<Value | null>;
  query: Accessor<string>;
  setQuery(text: string): void;
  filtered: Accessor<readonly Value[] | undefined>;
  label(value: Value): string;
  choose(value: Value, event: Event): void;
  highlighted: Signal<Value | undefined>;
  values: WeakMap<Element, Value>;
  ids: WeakMap<Element, string>;
  list: Signal<HTMLElement | null>;
  input: Signal<HTMLInputElement | null>;
  /** Moves the highlight from a key on the input or the list; true when it used the key. */
  navigate(event: KeyboardEvent): boolean;
  highlightStart(): void;
  listId: string;
  autoHighlight: boolean;
}

const ComboboxContext = createContext<ComboboxState<unknown> | null>(null, "combobox");

function currentCombobox(name: string): ComboboxState<unknown> {
  const state = readContext(ComboboxContext);
  if (!state) throw new Error(`${name} must be inside a Combobox`);
  return state;
}

function optionsOf(list: HTMLElement | null): HTMLElement[] {
  if (!list) return [];
  return [...list.querySelectorAll<HTMLElement>('[role="option"]')].filter(
    (option) => option.getAttribute("aria-disabled") !== "true",
  );
}

export function Combobox<Value>(props: ComboboxProps<Value>): Child {
  const inline = props.inline ?? false;
  const modal = props.modal ?? false;
  const popup = createPopup(inline ? { open: false } : props, {
    modal,
    closeWhenInactive: true,
  });
  const localValue = signal<Value | null>(props.defaultValue ?? null);
  const value = () => (props.value === undefined ? localValue() : read(props.value));
  const localQuery = signal("");
  const query = () => (props.inputValue === undefined ? localQuery() : read(props.inputValue));
  const label = (item: Value) => props.itemToStringLabel?.(item) ?? String(item);
  const filtered = computed(() => {
    if (props.filteredItems !== undefined) return read(props.filteredItems);
    if (props.items === undefined) return undefined;
    const text = query().trim().toLowerCase();
    const items = read(props.items);
    return text ? items.filter((item) => label(item).toLowerCase().includes(text)) : items;
  });
  const highlighted = signal<Value | undefined>(undefined);
  const list = signal<HTMLElement | null>(null);
  const values = new WeakMap<Element, Value>();
  const listed = () => inline || popup.open();

  const highlight = (option: HTMLElement | undefined) => {
    highlighted.set(option ? values.get(option) : undefined);
    option?.scrollIntoView?.({ block: "nearest" });
  };

  const state: ComboboxState<Value> = {
    popup,
    inline,
    modal,
    listed,
    value,
    query,
    setQuery(text) {
      if (props.inputValue === undefined) localQuery.set(text);
      props.onInputValueChange?.(text);
      if (!inline && !untrack(popup.open)) popup.setOpen(true, "imperative");
      // The list has redrawn for the new text; the first match takes the highlight.
      const options = optionsOf(untrack(list));
      if (props.autoHighlight || !text) {
        const chosen = options.find((option) => Object.is(values.get(option), untrack(value)));
        highlight(text ? options[0] : (chosen ?? (props.autoHighlight ? options[0] : undefined)));
      } else if (!options.some((option) => Object.is(values.get(option), untrack(highlighted)))) {
        highlight(undefined);
      }
    },
    filtered,
    label,
    choose(next, event) {
      if (props.value === undefined) localValue.set(next);
      props.onValueChange?.(next, { event });
      if (!inline) popup.setOpen(false, "item", event);
    },
    highlighted,
    values,
    ids: new WeakMap(),
    list,
    input: signal<HTMLInputElement | null>(null),
    navigate(event) {
      const options = optionsOf(untrack(list));
      const index = options.findIndex((option) =>
        Object.is(values.get(option), untrack(highlighted)),
      );
      switch (event.key) {
        case "ArrowDown":
        case "ArrowUp": {
          if (!inline && !untrack(popup.open)) {
            popup.setOpen(true, "imperative", event);
            return true;
          }
          const step = event.key === "ArrowDown" ? 1 : -1;
          const next =
            index < 0
              ? step > 0
                ? 0
                : options.length - 1
              : Math.min(Math.max(index + step, 0), options.length - 1);
          highlight(options[next]);
          return true;
        }
        case "Enter": {
          const current = options[index];
          if (!current || !listed()) return false;
          state.choose(values.get(current) as Value, event);
          return true;
        }
        default:
          return false;
      }
    },
    highlightStart() {
      const options = optionsOf(untrack(list));
      const chosen = options.find((option) => Object.is(values.get(option), untrack(value)));
      highlight(chosen ?? (props.autoHighlight ? options[0] : undefined));
    },
    listId: uniqueId("combobox-list"),
    autoHighlight: props.autoHighlight ?? false,
  };

  // A list opens with an empty search, and closing it empties the search again.
  effect(() => {
    if (popup.open() || inline) return;
    untrack(() => {
      highlighted.set(undefined);
      if (props.inputValue === undefined && localQuery() !== "") {
        localQuery.set("");
        props.onInputValueChange?.("");
      }
    });
  });

  return (
    <ComboboxContext.Provider value={state as ComboboxState<unknown>}>
      <PopupProvider popup={popup}>{props.children}</PopupProvider>
    </ComboboxContext.Provider>
  );
}

/** A visually hidden button that closes a list for screen readers, named Close. */
function HiddenClose(props: { state: ComboboxState<unknown> }): Child {
  return (
    // biome-ignore lint/a11y/useSemanticElements: matches the hidden dismiss control screen readers know
    // biome-ignore lint/a11y/useKeyWithClickEvents: screen readers press it; keys close the list through Escape
    <span
      role="button"
      tabIndex={-1}
      aria-label={text("general.action.close")}
      class="sr-only"
      onClick={(event) => props.state.popup.setOpen(false, "trigger", event)}
    />
  );
}

export type ComboboxTriggerProps = Omit<JSX.IntrinsicElements["button"], "class"> & {
  class?: string;
  size?: "sm" | "default";
  children?: Child;
};

/** A select-style trigger for a combobox whose input sits in its popup. */
export function ComboboxTrigger(props: ComboboxTriggerProps): Child {
  const state = currentCombobox("ComboboxTrigger");
  const { class: className, size = "default", children, ...rest } = props;
  return (
    <button
      type="button"
      data-slot="combobox-trigger"
      data-size={size}
      data-placeholder={() => (state.value() === null ? "" : undefined)}
      {...rest}
      {...triggerProps(state.popup, "listbox")}
      class={cn(
        "flex w-fit items-center justify-between gap-2 rounded-md border border-transparent bg-field py-2 pr-2 pl-3 text-control whitespace-nowrap touch:text-draft transition-[background-color,border-color,box-shadow] duration-standard ease-standard outline-none select-none hover:bg-field-hover focus-visible:border-focus focus-visible:shadow-focus-ring focus-visible:outline-none disabled:opacity-[var(--disabled-opacity)] aria-invalid:border-destructive aria-invalid:shadow-danger-ring aria-expanded:bg-field-hover data-placeholder:text-muted-foreground data-[size=default]:h-8 data-[size=sm]:h-7 touch:data-[size=default]:h-(--size-touch-target) data-[size=sm]:touch-hit [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className,
      )}
    >
      {children}
      <ChevronsUpDownIcon class="pointer-events-none size-3.5 text-muted-foreground" />
    </button>
  );
}

/** The chosen value's label, or `placeholder` while nothing is chosen. */
export function ComboboxValue(props: { placeholder?: Child }): Child {
  const state = currentCombobox("ComboboxValue");
  return (
    <span data-slot="combobox-value">
      {() => {
        const current = state.value();
        return current === null ? (props.placeholder ?? null) : state.label(current);
      }}
    </span>
  );
}

export type ComboboxInputProps = Omit<
  JSX.IntrinsicElements["input"],
  "class" | "value" | "role"
> & {
  class?: string;
};

/** The combobox's text field: Stoa's Input, filtering the list as the user types. */
export function ComboboxInput(props: ComboboxInputProps): Child {
  const state = currentCombobox("ComboboxInput");
  const { class: className, onInput, onKeyDown, ref, ...rest } = props;
  const insideContent = signal(true);
  return [
    <input
      type="text"
      autocomplete="off"
      data-slot="input"
      role="combobox"
      aria-autocomplete="list"
      aria-expanded={() => (state.listed() ? "true" : "false")}
      aria-controls={() => (state.listed() ? state.listId : undefined)}
      aria-activedescendant={() => {
        const current = state.highlighted();
        if (current === undefined) return undefined;
        const option = optionsOf(state.list()).find((element) =>
          Object.is(state.values.get(element), current),
        );
        return option?.id;
      }}
      {...rest}
      value={state.query}
      ref={(element) => {
        state.input.set(element);
        insideContent.set(Boolean(element.closest('[data-slot="combobox-content"]')));
        queueMicrotask(() =>
          insideContent.set(
            element.isConnected && Boolean(element.closest('[data-slot="combobox-content"]')),
          ),
        );
        onCleanup(() => {
          if (state.input.peek() === element) state.input.set(null);
        });
        ref?.(element);
      }}
      onInput={(event) => {
        onInput?.(event);
        state.setQuery(event.currentTarget.value);
      }}
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (event.defaultPrevented || event.isComposing) return;
        if (state.navigate(event)) event.preventDefault();
      }}
      class={cn(inputClass, className)}
    />,
    // A field outside the popup gets the list's hidden close button beside it.
    () =>
      !state.inline && !insideContent() && state.popup.open() ? (
        <HiddenClose state={state} />
      ) : null,
  ];
}

export interface ComboboxContentProps extends FocusOptions {
  class?: string;
  style?: JSX.IntrinsicElements["div"]["style"];
  side?: Side;
  align?: Align;
  sideOffset?: number;
  alignOffset?: number;
  /** What the list is placed against; its trigger, or its input when there is no trigger. */
  anchor?: () => Anchor | null | undefined;
  ref?: (element: HTMLElement) => void;
  onKeyDown?: (event: KeyboardEvent) => void;
  children: Child;
}

/** The list's layer, anchored to the trigger, the input or `anchor`, on the menu material. */
export function ComboboxContent(props: ComboboxContentProps): Child {
  const state = currentCombobox("ComboboxContent");
  if (state.inline) return props.children;
  return (
    <Floating
      popup={state.popup}
      anchor={() => props.anchor?.() ?? state.popup.trigger.peek() ?? state.input.peek()}
      side={props.side ?? "bottom"}
      align={props.align ?? "start"}
      sideOffset={props.sideOffset ?? 4}
      alignOffset={props.alignOffset ?? 0}
      initialFocus={props.initialFocus}
      finalFocus={props.finalFocus}
    >
      {(popupProps) => (
        // biome-ignore lint/a11y/noStaticElementInteractions: the layer delegates typing to its search field.
        <div
          data-slot="combobox-content"
          onKeyDown={props.onKeyDown}
          style={props.style}
          ref={(element) => {
            popupProps.ref(element);
            props.ref?.(element);
            // The chosen item takes the highlight as the list opens.
            queueMicrotask(() => state.highlightStart());
          }}
          class={cn(
            "relative isolate z-50 flex max-h-(--available-height) w-(--anchor-width) min-w-36 origin-(--transform-origin) flex-col overflow-hidden rounded-xl bg-popover/90 text-popover-foreground shadow-layer-popover backdrop-blur-xl backdrop-saturate-150 duration-fast ease-standard outline-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-98 data-closed:animate-out data-closed:fade-out-0 data-closed:duration-instant",
            props.class,
          )}
        >
          {state.modal && <HiddenClose state={state} />}
          {props.children}
          {state.modal && <HiddenClose state={state} />}
        </div>
      )}
    </Floating>
  );
}

/**
 * The options. Give a render function to draw the combobox's (filtered) `items`, or the rows
 * themselves when the caller filters.
 */
export function ComboboxList(props: {
  class?: string;
  ref?: (element: HTMLElement) => void;
  children: Child | ((item: unknown) => Child);
}): Child {
  const state = currentCombobox("ComboboxList");
  const children = props.children;
  const rows =
    typeof children === "function" && children.length > 0
      ? (() => (
          <For each={() => state.filtered() ?? []}>
            {(item) => (children as (item: unknown) => Child)(item())}
          </For>
        ))()
      : (children as Child);
  return (
    <div
      id={state.listId}
      role="listbox"
      tabIndex={-1}
      data-slot="combobox-list"
      data-empty={() => (state.filtered()?.length === 0 ? "" : undefined)}
      ref={(element) => {
        state.list.set(element);
        onCleanup(() => {
          if (state.list.peek() === element) state.list.set(null);
        });
        props.ref?.(element);
        if (state.inline) queueMicrotask(() => state.highlightStart());
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (state.navigate(event)) event.preventDefault();
      }}
      class={cn(
        "min-h-0 flex-1 scroll-py-1 overflow-y-auto overscroll-contain p-1 outline-none data-empty:p-0",
        props.class,
      )}
    >
      {rows}
    </div>
  );
}

/** One choice: a 32px row with 8px corners (44px on touch), checked at its end when chosen. */
export function ComboboxItem(props: {
  value: unknown;
  disabled?: boolean;
  class?: string;
  "aria-label"?: string;
  children: Child;
}): Child {
  const state = currentCombobox("ComboboxItem");
  const id = uniqueId("combobox-item");
  const selected = () => Object.is(state.value(), props.value);
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the field's or list's keydown picks the highlighted option
    <div
      id={id}
      role="option"
      tabIndex={-1}
      aria-label={props["aria-label"]}
      data-slot="combobox-item"
      aria-selected={() => (selected() ? "true" : "false")}
      aria-disabled={props.disabled ? "true" : undefined}
      data-disabled={props.disabled ? "" : undefined}
      data-selected={() => (selected() ? "" : undefined)}
      data-highlighted={() => (Object.is(state.highlighted(), props.value) ? "" : undefined)}
      ref={(element) => state.values.set(element, props.value)}
      // Pressing an item keeps focus in the field.
      onMouseDown={(event) => event.preventDefault()}
      onPointerMove={(event) => {
        if (!props.disabled && event.pointerType !== "touch") state.highlighted.set(props.value);
      }}
      onClick={(event) => {
        if (!props.disabled) state.choose(props.value, event);
      }}
      class={cn(
        "relative flex w-full cursor-default items-center gap-2 rounded-md py-1 min-h-8 touch:min-h-(--size-touch-target) pr-8 pl-2 text-control outline-hidden select-none data-highlighted:bg-interactive-hover data-highlighted:text-foreground data-disabled:pointer-events-none data-disabled:opacity-[var(--disabled-opacity)] [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        props.class,
      )}
    >
      {props.children}
      {() =>
        selected() ? (
          <span class="pointer-events-none absolute right-2 flex size-4 items-center justify-center">
            <CheckIcon class="pointer-events-none text-muted-foreground" />
          </span>
        ) : null
      }
    </div>
  );
}

/** What the list shows when nothing matches; it draws only then. */
export function ComboboxEmpty(props: { class?: string; children: Child }): Child {
  const state = currentCombobox("ComboboxEmpty");
  return (
    <div
      data-slot="combobox-empty"
      class={cn("px-3 py-2 text-control text-muted-foreground empty:hidden", props.class)}
    >
      {() => (state.filtered()?.length === 0 ? props.children : null)}
    </div>
  );
}

type Slotted = { class?: string; children?: Child };

export function ComboboxGroup(props: Slotted): Child {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a listbox groups options with role="group"
    <div role="group" data-slot="combobox-group" class={cn("scroll-my-1", props.class)}>
      {props.children}
    </div>
  );
}

export function ComboboxLabel(props: Slotted): Child {
  return (
    <div
      data-slot="combobox-label"
      class={cn("px-2 py-1 text-caption text-muted-foreground", props.class)}
    >
      {props.children}
    </div>
  );
}

export function ComboboxSeparator(props: { class?: string }): Child {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a list's separator, as Base UI drew it
    // biome-ignore lint/a11y/useFocusableInteractive: a static separator takes no focus
    <div
      // biome-ignore lint/a11y/useAriaPropsForRole: a static separator has no value
      role="separator"
      data-slot="combobox-separator"
      class={cn("pointer-events-none mx-2 my-1 h-px bg-border", props.class)}
    />
  );
}

export type { OpenChangeDetails as ComboboxChangeDetails };
