/**
 * The Agent Pane's pickers, on Stoa's view combobox. On the desktop layout a list opens against
 * its control; on a compact screen it is a bottom sheet under the list's title. Choosing an
 * option, Escape, a press outside or
 * Back close it, and it closes when its Pane leaves the screen. While open it is an overlay of the
 * Pane, so the Pane's shortcuts leave keys to it. The arrow keys move the highlight from the search
 * field or the list and Enter picks the highlighted option: the chosen one as the list opens, the
 * first match while the user types. Options are filtered here unless the caller answers the search
 * itself; instead of options the list may hold the caller's own content, such as the model browser.
 */

import { type ComboboxOption, searchComboboxOptions } from "@stoa/agent-core/combobox-search";
import { isNarrowWindow } from "@stoa/agent-core/constants/layout";
import { text } from "@stoa/agent-core/i18n/text";
import {
  type Accessor,
  type Child,
  computed,
  effect,
  For,
  type MaybeAccessor,
  read,
  signal,
  untrack,
} from "@stoa/view";
import { cn } from "@/lib/utils";
import { coarsePointer } from "@/touch-input";
import { Button } from "@/ui/button";
import { buttonVariants } from "@/ui/button-variants";
import {
  type ComboboxChangeDetails,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxList,
  Combobox as StoaCombobox,
  ComboboxItem as StoaComboboxItem,
} from "@/ui/combobox";
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from "@/ui/drawer";
import { ArrowLeft, ChevronDown, File, Folder, Search } from "@/ui/icons";
import { Input } from "@/ui/input";
import type { OpenMethod } from "@/ui/layer";
import { surfaceActive } from "@/ui/surface";
import { paneOverlay } from "./pane-overlay";
import { focusSearchOnOpen, typeIntoPickerSearch } from "./picker-search-focus";

export type { ComboboxOption };

/** Six options can be scanned in place; longer option lists offer search. */
export function hasOptionSearch(count: number): boolean {
  return count > 6;
}

/** A header's search field, whose query the caller answers. */
export interface ComboboxSearch {
  onChange(value: string): void;
  onFocus?(): void;
  onBlur?(): void;
  /** A new key empties the field. */
  resetKey?: unknown;
  placeholder?: string;
  autoFocus?: boolean;
  testID?: string;
}

/** A list's header: a title with an optional way back and mark, and its search field. */
export interface ComboboxHeader {
  title: string;
  subtitle?: Child;
  back?: { onPress: () => void; label?: string; accessibilityLabel?: string };
  leading?: Child;
  search?: ComboboxSearch;
}

export interface ComboboxProps {
  options: MaybeAccessor<readonly ComboboxOption[]>;
  /** The chosen option's id. */
  value: MaybeAccessor<string>;
  onSelect(id: string): void;
  /** Draws an option's content; its row is the list's. */
  renderOption?: (option: Accessor<ComboboxOption>, selected: Accessor<boolean>) => Child;
  /** Hears the search query, which the caller may answer by changing the options. */
  onQueryChange?(query: string): void;
  searchable?: MaybeAccessor<boolean>;
  /** The caller answers the search itself, so the options are shown as given. */
  remoteSearch?: boolean;
  placeholder?: string;
  emptyText?: string;
  /** The sheet's title on a compact screen when there is no `header`. */
  title?: string;
  /** Replaces the title and the built-in search field. */
  header?: MaybeAccessor<ComboboxHeader | undefined>;
  /** Whether the caller's content scrolls in the sheet, and in the popover (off when it scrolls itself). */
  sheetScrolls?: boolean;
  popoverScrolls?: boolean;
  open: MaybeAccessor<boolean>;
  onOpenChange(open: boolean): void;
  /** Which side of its control the popover opens on; below by default. */
  placement?: MaybeAccessor<"above" | "below" | undefined>;
  /** The popover's least width, over the control's width. */
  minWidth?: MaybeAccessor<number | undefined>;
  /** Keeps the popover at that width as its content changes. */
  lockWidth?: boolean;
  /** A fixed popover height instead of the 400px limit. */
  height?: MaybeAccessor<number | undefined>;
  /** The control the list opens against. */
  anchor: () => HTMLElement | null | undefined;
  /** The caller's own content in place of options. */
  children?: Child;
  /** Content under the options or the caller's content, such as how a choice applies. */
  footer?: Child;
}

interface Picker {
  props: ComboboxProps;
  header: Accessor<ComboboxHeader | undefined>;
  search: Accessor<ComboboxSearch | undefined>;
  /** Whether the caller's content replaces the options. */
  own: boolean;
  builtInSearch: Accessor<boolean>;
  query: Accessor<string>;
  setQuery(value: string): void;
  close(): void;
  rows: Child;
  list: ReturnType<typeof signal<HTMLElement | null>>;
  input: ReturnType<typeof signal<HTMLInputElement | null>>;
  /** Wraps a part in Stoa's combobox, drawn in place on a compact screen. */
  root(inline: boolean, children: Child): Child;
}

export function Combobox(props: ComboboxProps): Child {
  const active = surfaceActive();
  const open = computed(() => read(props.open));
  const sheet = computed(() => isNarrowWindow());
  const header = computed(() => read(props.header));
  const search = computed(() => header()?.search);
  const query = signal("");
  const own = props.children !== undefined;

  const tellQuery = (value: string) => {
    const field = untrack(search);
    if (field) field.onChange(value);
    else props.onQueryChange?.(value);
  };
  const setQuery = (value: string) => {
    query.set(value);
    tellQuery(value);
  };
  const close = () => {
    props.onOpenChange(false);
    query.set("");
    if (!untrack(search)) props.onQueryChange?.("");
  };

  // A list opens with an empty search; a caller filtering the options hears that it is empty.
  effect(() => {
    if (!open()) return;
    untrack(() => {
      query.set("");
      if (!search()) props.onQueryChange?.("");
    });
  });
  // A list belongs to the Pane that opened it: when the Pane leaves the screen it closes.
  effect(() => {
    if (open() && !active()) untrack(close);
  });
  paneOverlay(() => open() && active());
  const options = computed(() => read(props.options));
  const builtInSearch = computed(() => read(props.searchable) ?? hasOptionSearch(options().length));
  const filtersLocally = computed(() => builtInSearch() && !props.remoteSearch && !search());
  const visible = computed(() =>
    filtersLocally() ? searchComboboxOptions(options(), query()) : options(),
  );
  const labels = computed(() => new Map(options().map((option) => [option.id, option.label])));
  const chosen = computed(() => {
    const value = read(props.value);
    return !own && options().some((option) => option.id === value) ? value : null;
  });

  const picker: Picker = {
    props,
    header,
    search,
    own,
    builtInSearch,
    query,
    setQuery,
    close,
    list: signal<HTMLElement | null>(null),
    input: signal<HTMLInputElement | null>(null),
    rows: own ? null : (
      <For each={visible} keyBy={(option) => option.id}>
        {(option) => {
          const selected = () => option().id === read(props.value);
          return (
            <StoaComboboxItem value={option().id} aria-label={option().label}>
              {props.renderOption ? (
                props.renderOption(option, selected)
              ) : (
                <ComboboxItem
                  label={() => option().label}
                  description={() => option().description}
                  kind={option().kind}
                />
              )}
            </StoaComboboxItem>
          );
        }}
      </For>
    ),
    root: (inline, children) => (
      <StoaCombobox<string>
        open={open}
        onOpenChange={(next: boolean, details: ComboboxChangeDetails) => {
          if (next || details.reason === "item") return;
          // A press on the list's own control closes it through the control.
          const target = details.event?.target;
          if (
            details.reason === "outside" &&
            target instanceof Node &&
            props.anchor()?.contains(target)
          ) {
            details.cancel();
            return;
          }
          close();
        }}
        value={chosen}
        onValueChange={(id) => {
          props.onSelect(id);
          close();
        }}
        inputValue={query}
        onInputValueChange={setQuery}
        items={own ? undefined : () => options().map((option) => option.id)}
        filteredItems={own ? undefined : () => visible().map((option) => option.id)}
        itemToStringLabel={(id) => labels().get(id) ?? id}
        autoHighlight
        modal={!inline}
        inline={inline}
      >
        {children}
      </StoaCombobox>
    ),
  };

  return () => {
    if (!active()) return null;
    return sheet() ? <ComboboxSheet picker={picker} /> : <ComboboxPopover picker={picker} />;
  };
}

/** Whether the list has a search field, and whether it is the combobox's own. */
function searchFieldOf(picker: Picker): boolean {
  const search = picker.search();
  if (picker.own) return search !== undefined;
  return search !== undefined || picker.builtInSearch();
}

function placeholderOf(picker: Picker): string {
  const search = picker.search();
  if (search) return search.placeholder ?? text("common.actions.search");
  return picker.props.placeholder ?? text("common.placeholders.search");
}

/** The caller's header search, kept in its field until its reset key changes. */
function headerSearchValue(search: Accessor<ComboboxSearch | undefined>) {
  const value = signal("");
  let key = untrack(search)?.resetKey;
  effect(() => {
    const next = search()?.resetKey;
    if (next === key) return;
    key = next;
    untrack(() => value.set(""));
  });
  return {
    value,
    change(next: string) {
      value.set(next);
      untrack(search)?.onChange(next);
    },
  };
}

/** The part under the header: the caller's content, or the options and what shows when none match. */
function Body(props: { picker: Picker; scrolls: boolean }): Child {
  const { picker } = props;
  if (picker.own)
    return (
      <div
        class={cn(
          "flex min-h-0 flex-1 flex-col",
          props.scrolls && "overflow-y-auto overscroll-contain",
        )}
      >
        {picker.props.children}
      </div>
    );
  return [
    <ComboboxList ref={(element) => picker.list.set(element)}>{picker.rows}</ComboboxList>,
    <ComboboxEmpty>
      {picker.props.emptyText ?? text("common.empty.noOptionsMatchSearch")}
    </ComboboxEmpty>,
  ];
}

function Field(props: { picker: Picker; value: Accessor<string>; change(value: string): void }) {
  const { picker } = props;
  const shown = computed(() => searchFieldOf(picker));
  // The field is made once while shown, so the caller's new header keeps the cursor in it.
  return () =>
    shown()
      ? untrack(() => (
          <SearchField
            combobox={!picker.own}
            search={picker.search}
            placeholder={() => placeholderOf(picker)}
            value={props.value}
            onChange={props.change}
            ref={(element) => picker.input.set(element)}
          />
        ))
      : null;
}

/**
 * Gives focus back, as the list closes, to what held it when the list opened, unless the list's
 * caller has moved it on (the Composer takes the cursor back as its controls close).
 */
function restoreFocusOnClose(p: ComboboxProps, popup: Accessor<HTMLElement | null>): void {
  let opener: Element | null = null;
  effect(() => {
    if (read(p.open)) {
      opener = coarsePointer() ? (untrack(p.anchor) ?? null) : document.activeElement;
      return;
    }
    const target = opener;
    opener = null;
    const focused = document.activeElement;
    const inside = focused === document.body || (untrack(popup)?.contains(focused) ?? false);
    if (inside && target instanceof HTMLElement && target.isConnected)
      target.focus({ preventScroll: true });
  });
}

function ComboboxPopover(props: { picker: Picker }): Child {
  const { picker } = props;
  const p = picker.props;
  const headerField = headerSearchValue(() => (picker.own ? picker.search() : undefined));
  const popup = signal<HTMLElement | null>(null);
  restoreFocusOnClose(p, popup);
  const floor = () => `max(var(--anchor-width), ${read(p.minWidth) ?? 0}px)`;
  const style = () => {
    const width = p.lockWidth
      ? { width: floor(), "min-width": floor(), "max-width": floor() }
      : { width: "auto", "min-width": floor(), "max-width": `max(400px, ${floor()})` };
    const height = read(p.height);
    return height === undefined
      ? { ...width, "max-height": "min(400px, var(--available-height))" }
      : { ...width, height: `min(${height}px, var(--available-height))` };
  };
  const focusOnOpen = (method: OpenMethod) => {
    const search = picker.search();
    const searchFirst = picker.own ? Boolean(search?.autoFocus) : searchFieldOf(picker);
    const input = picker.input.peek();
    if (searchFirst && input && focusSearchOnOpen(method)) return input;
    return picker.list.peek() ?? popup.peek();
  };
  return picker.root(
    false,
    <ComboboxContent
      anchor={p.anchor}
      side={read(p.placement) === "above" ? "top" : "bottom"}
      align="start"
      style={style}
      initialFocus={focusOnOpen}
      onKeyDown={(event) => typeIntoPickerSearch(event, picker.input.peek())}
      finalFocus={false}
      ref={(element) => popup.set(element)}
    >
      {() => {
        const header = picker.header();
        return header && (header.back || header.leading) ? (
          <HeaderRow
            header={header}
            class="px-3 pt-2"
            title={
              <span class="min-w-0 flex-1 truncate text-control font-medium">{header.title}</span>
            }
          />
        ) : null;
      }}
      <Field
        picker={picker}
        value={picker.own ? headerField.value : picker.query}
        change={picker.own ? headerField.change : picker.setQuery}
      />
      <Body picker={picker} scrolls={p.popoverScrolls ?? true} />
      {p.footer}
    </ComboboxContent>,
  );
}

function ComboboxSheet(props: { picker: Picker }): Child {
  const { picker } = props;
  const p = picker.props;
  const headerField = headerSearchValue(() => (picker.own ? picker.search() : undefined));
  let popup: HTMLElement | undefined;
  const heading = () => picker.header() ?? { title: p.title ?? text("common.actions.select") };
  const body = [
    <DrawerHeader>
      {() => {
        const header = heading();
        return [
          <HeaderRow
            header={header}
            title={<DrawerTitle class="min-w-0 flex-1 truncate">{header.title}</DrawerTitle>}
          />,
          header.subtitle,
        ];
      }}
    </DrawerHeader>,
    <Field picker={picker} value={headerField.value} change={headerField.change} />,
    <Body picker={picker} scrolls={p.sheetScrolls ?? true} />,
    p.footer,
  ];
  return (
    <Drawer
      open={() => read(p.open)}
      onOpenChange={(next) => {
        if (!next) picker.close();
      }}
      swipeDirection="down"
      // A list opened from a sheet's row opens over that sheet, which keeps the one dimmed backdrop.
      nested={() => Boolean(p.anchor()?.closest('[role="dialog"]'))}
    >
      <DrawerContent
        side="bottom"
        class="gap-0"
        ref={(element) => {
          popup = element;
        }}
        initialFocus={(method) => {
          const input = picker.input.peek();
          if (searchFieldOf(picker) && input && focusSearchOnOpen(method)) return input;
          return picker.list.peek() ?? popup;
        }}
        finalFocus={(method) =>
          method === "touch" || method === "pen" ? false : (p.anchor() ?? false)
        }
        onKeyDown={(event) => typeIntoPickerSearch(event, picker.input.peek())}
      >
        {picker.own ? body : picker.root(true, body)}
      </DrawerContent>
    </Drawer>
  );
}

/** A list's search field, led by a magnifier: the combobox's own, or a field for the caller. */
export function SearchField(props: {
  /** Whether the field filters the combobox's options and moves through them. */
  combobox: boolean;
  placeholder: MaybeAccessor<string>;
  search?: Accessor<ComboboxSearch | undefined>;
  value?: Accessor<string>;
  onChange?: (value: string) => void;
  ref?: (element: HTMLInputElement) => void;
}): Child {
  const search = () => props.search?.();
  const field = {
    placeholder: props.placeholder,
    class: "pl-8",
    "data-testid": () => search()?.testID,
    onFocus: () => untrack(search)?.onFocus?.(),
    onBlur: () => untrack(search)?.onBlur?.(),
    autocapitalize: "none",
    autocorrect: "off" as const,
    spellcheck: false,
    ref: props.ref,
  };
  return (
    <div class="relative flex-none px-2 py-2">
      <Search class="pointer-events-none absolute top-1/2 left-4 size-4 -translate-y-1/2 text-muted-foreground" />
      {props.combobox ? (
        <ComboboxInput {...field} />
      ) : (
        <Input
          {...field}
          value={props.value ?? ""}
          onInput={(event) => props.onChange?.(event.currentTarget.value)}
        />
      )}
    </div>
  );
}

/** A header's row: its way back, its mark and its title. */
export function HeaderRow(props: { header: ComboboxHeader; class?: string; title: Child }): Child {
  const back = props.header.back;
  return (
    <div class={cn("flex min-w-0 items-center gap-2", props.class)}>
      {back ? (
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={back.accessibilityLabel ?? back.label ?? text("common.actions.back")}
          onClick={() => back.onPress()}
        >
          <ArrowLeft />
        </Button>
      ) : null}
      {props.header.leading ? (
        <span class="flex shrink-0 items-center justify-center">{props.header.leading}</span>
      ) : null}
      {props.title}
    </div>
  );
}

export interface ComboboxItemProps {
  label: MaybeAccessor<string>;
  description?: MaybeAccessor<string | undefined>;
  kind?: ComboboxOption["kind"];
  leadingSlot?: Child;
  trailingSlot?: Child;
  testID?: string;
}

/**
 * An option's content: an optional leading mark (or a folder or file icon by `kind`), the label and
 * the muted description beside it, and trailing content. The row around it highlights it and
 * checks the chosen one.
 */
export function ComboboxItem(props: ComboboxItemProps): Child {
  let leading: Child = props.leadingSlot ?? null;
  if (!leading && props.kind === "directory") leading = <Folder class="text-muted-foreground" />;
  else if (!leading && props.kind === "file") leading = <File class="text-muted-foreground" />;
  return (
    <span class="flex min-w-0 flex-1 items-center gap-2" data-testid={props.testID}>
      {leading ? (
        <span class="flex size-4 shrink-0 items-center justify-center" aria-hidden="true">
          {leading}
        </span>
      ) : null}
      <span class="flex min-w-0 flex-1 items-baseline gap-2">
        <span class="shrink-0 truncate">{props.label}</span>
        {() => {
          const description = read(props.description);
          return description ? (
            <span class="min-w-0 truncate text-meta text-muted-foreground">{description}</span>
          ) : null;
        }}
      </span>
      {props.trailingSlot ? (
        <span class="flex shrink-0 items-center gap-1">{props.trailingSlot}</span>
      ) : null}
    </span>
  );
}

/** How a control that opens a list is drawn: in the Composer's toolbar, or as a sheet's row. */
export type ComboboxTriggerVariant = "toolbar" | "row";

/**
 * The Button a list's control is: a ghost Button in the toolbar, a filled full-width row in a
 * sheet. On touch screens a labelled toolbar control takes the toolbar's touch height, and a
 * glyph alone keeps its size and takes presses across the touch target.
 */
export function comboboxTriggerButton(variant: ComboboxTriggerVariant, iconOnly: boolean) {
  if (variant === "row")
    return {
      variant: "secondary",
      size: "default",
      touch: "grow",
      class: "h-auto min-h-11 w-full min-w-0 justify-start gap-2 rounded-md px-4",
    } as const;
  return {
    variant: "ghost",
    size: iconOnly ? "icon-sm" : "sm",
    touch: iconOnly ? "reach" : "grow",
    class: iconOnly ? undefined : "min-w-0 shrink",
  } as const;
}

/**
 * A control that opens a list: Stoa's Button holding the control's content and a chevron (`null`
 * drops it). It reads as expanded while its list is open. A press does not reach the row around it.
 */
export function ComboboxTrigger(props: {
  children?: Child;
  chevron?: Child | null;
  variant?: MaybeAccessor<ComboboxTriggerVariant>;
  iconOnly?: MaybeAccessor<boolean>;
  open?: MaybeAccessor<boolean | undefined>;
  pressed?: MaybeAccessor<boolean | undefined>;
  disabled?: MaybeAccessor<boolean | undefined>;
  accessibilityLabel?: MaybeAccessor<string | undefined>;
  testID?: string;
  onPress?: (event: MouseEvent) => void;
  ref?: (element: HTMLButtonElement) => void;
}): Child {
  const look = computed(() =>
    comboboxTriggerButton(read(props.variant ?? "toolbar"), read(props.iconOnly ?? false)),
  );
  const disabled = () => Boolean(read(props.disabled));
  return (
    <Button
      variant={() => look().variant}
      size={() => look().size}
      touch={() => look().touch}
      class={() => look().class}
      disabled={disabled}
      aria-disabled={() => (disabled() ? "true" : undefined)}
      aria-expanded={() => {
        const open = read(props.open);
        return open === undefined ? undefined : String(open);
      }}
      aria-pressed={() => {
        const pressed = read(props.pressed);
        return pressed === undefined ? undefined : String(pressed);
      }}
      aria-label={props.accessibilityLabel}
      data-testid={props.testID}
      ref={props.ref}
      onClick={(event) => {
        event.stopPropagation();
        if (!event.altKey) props.onPress?.(event);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") event.stopPropagation();
      }}
    >
      {props.children}
      {props.chevron === null
        ? null
        : (props.chevron ?? <ChevronDown class="text-muted-foreground" />)}
    </Button>
  );
}

/**
 * An invisible copy of a toolbar control's box around `children`, for measuring how wide the
 * control would be with that content. It takes no input and is hidden from assistive technology.
 */
export function ComboboxTriggerMeasure(props: { children: Child }): Child {
  const look = comboboxTriggerButton("toolbar", false);
  return (
    <div
      aria-hidden="true"
      inert
      class={cn(
        buttonVariants({ variant: look.variant, size: look.size, touch: look.touch }),
        look.class,
        "pointer-events-none shrink-0",
      )}
    >
      {props.children}
    </div>
  );
}
