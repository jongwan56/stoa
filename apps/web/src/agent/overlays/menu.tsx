/**
 * The Agent Pane's menus, on Stoa's view menu. A menu opens from a Pane element (`MenuTrigger`),
 * or at the point of a secondary click (`ContextMenu`), as a popover beside it; on a compact screen
 * a menu that asks for it is a bottom sheet under its title instead. While open it is an overlay
 * of the Pane: the Pane's shortcuts and find leave keys to it, a text field gives up the cursor so an
 * on-screen keyboard goes away, and it closes for good when its Pane leaves the screen. An item
 * closes the menu as it is chosen unless it asks not to.
 */
import { isNarrowWindow } from "@stoa/agent-core/constants/layout";
import {
  type Accessor,
  type Child,
  computed,
  createContext,
  effect,
  type MaybeAccessor,
  read,
  readContext,
  signal,
  untrack,
} from "@stoa/view";
import { cn } from "@/lib/utils";
import { buttonVariants } from "@/ui/button-variants";
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from "@/ui/drawer";
import { Check, CheckCircle, LoaderCircle } from "@/ui/icons";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  ContextMenu as StoaContextMenu,
  ContextMenuTrigger as StoaContextMenuTrigger,
} from "@/ui/menu";
import type { Align, Side } from "@/ui/position";
import { surfaceActive } from "@/ui/surface";
import { dismissKeyboardOnOpen, paneOverlay } from "./pane-overlay";

/** How a menu is drawn: beside its trigger, or as a bottom sheet. */
export type MenuPresentation = "popover" | "sheet";
/** How a menu is drawn on a compact screen; wide screens always draw a popover. */
export type MenuCompactMode = MenuPresentation;
/** An item's progress once chosen: busy, done, or neither. */
export type ActionStatus = "pending" | "success" | "idle";

export interface MenuOptions {
  /** Controls whether the menu is open; without it the menu keeps its own state. */
  open?: MaybeAccessor<boolean>;
  defaultOpen?: boolean;
  onOpenChange?(open: boolean): void;
  compactMode?: MaybeAccessor<MenuCompactMode>;
}

export interface PaneMenu {
  /** Whether the menu was asked to be open. */
  open: Accessor<boolean>;
  /** Whether it is on screen: open, and its Pane shown. */
  shown: Accessor<boolean>;
  setOpen(open: boolean): void;
  presentation: Accessor<MenuPresentation>;
  /** Runs a chosen item's action, closing the menu first when the item asks for it. */
  choose(action: (() => void) | undefined, close: boolean): void;
}

/**
 * A menu's state in the current scope, shown while its surface (`active`, the Pane's activity by
 * default) is.
 */
export function createPaneMenu(
  options: MenuOptions,
  active: Accessor<boolean> = surfaceActive(),
): PaneMenu {
  const own = signal(options.defaultOpen ?? false);
  const open = computed(() => (options.open === undefined ? own() : read(options.open)));
  const setOpen = (next: boolean) => {
    if (options.open === undefined) own.set(next);
    options.onOpenChange?.(next);
  };
  const shown = computed(() => open() && active());
  const presentation = computed<MenuPresentation>(() =>
    read(options.compactMode ?? "popover") === "sheet" && isNarrowWindow() ? "sheet" : "popover",
  );
  paneOverlay(shown);
  dismissKeyboardOnOpen(open);
  // A menu belongs to the Pane that opened it: it does not wait hidden to come back with the Pane.
  effect(() => {
    if (open() && !active()) untrack(() => setOpen(false));
  });
  return {
    open,
    shown,
    setOpen,
    presentation,
    choose(action, close) {
      if (close) setOpen(false);
      action?.();
    },
  };
}

const MenuState = createContext<PaneMenu | null>(null, "pane-menu");

/** The menu around the caller. */
export function currentMenu(name = "currentMenu"): PaneMenu {
  const menu = readContext(MenuState);
  if (!menu) throw new Error(`${name} must be inside a Pane menu`);
  return menu;
}

export type MenuProps = MenuOptions & { children: Child };

/** A menu opened by pressing its trigger. Compose a `MenuTrigger` and a `MenuContent` inside. */
export function Menu(props: MenuProps): Child {
  const menu = createPaneMenu(props);
  return (
    <MenuState.Provider value={menu}>
      <DropdownMenu
        open={() => menu.shown() && menu.presentation() === "popover"}
        onOpenChange={(next) => menu.setOpen(next)}
      >
        {props.children}
      </DropdownMenu>
    </MenuState.Provider>
  );
}

/**
 * A menu opened by a secondary click (or Android's long press, which the browser reports as one) on
 * its `ContextMenuTrigger`, at the point of the click. Compact screens show it as a sheet.
 */
export function ContextMenu(props: MenuProps): Child {
  const menu = createPaneMenu({ ...props, compactMode: props.compactMode ?? "sheet" });
  return (
    <MenuState.Provider value={menu}>
      <StoaContextMenu
        open={() => menu.shown() && menu.presentation() === "popover"}
        onOpenChange={(next) => menu.setOpen(next)}
      >
        {props.children}
      </StoaContextMenu>
    </MenuState.Provider>
  );
}

export interface MenuTriggerProps {
  ref: (element: HTMLElement) => void;
  "aria-expanded": Accessor<"true" | "false">;
  onClick: (event: MouseEvent) => void;
}

function isDisabled(element: EventTarget | null): boolean {
  return (
    element instanceof HTMLElement &&
    ((element as HTMLButtonElement).disabled || element.getAttribute("aria-disabled") === "true")
  );
}

/**
 * Makes a Pane element the menu's trigger: `{(trigger) => <Button {...trigger}>…</Button>}`.
 * Pressing it opens and closes the menu, it reads as expanded while the menu is open, and the menu
 * is placed against it and gives focus back to it.
 */
export function MenuTrigger(props: { children: (trigger: MenuTriggerProps) => Child }): Child {
  const menu = currentMenu("MenuTrigger");
  return (
    <DropdownMenuTrigger>
      {(stoa) =>
        props.children({
          ref: stoa.ref,
          "aria-expanded": () => (menu.open() ? "true" : "false"),
          onClick: (event) => {
            if (!isDisabled(event.currentTarget)) menu.setOpen(!untrack(menu.open));
          },
        })
      }
    </DropdownMenuTrigger>
  );
}

/**
 * Makes an area of the Pane open the context menu on a secondary click, at its point:
 * `{(trigger) => <div {...trigger}>…</div>}`. A held touch stays the area's own.
 */
export function ContextMenuTrigger(props: {
  children: (trigger: { ref: (element: HTMLElement) => void }) => Child;
}): Child {
  return (
    <StoaContextMenuTrigger longPress={false}>
      {(stoa) => props.children({ ref: stoa.ref })}
    </StoaContextMenuTrigger>
  );
}

export interface MenuContentProps {
  /** Title of the sheet a compact screen shows; popovers have none. */
  sheetTitle?: string;
  side?: Side;
  align?: Align;
  /** Gap between the trigger (or the point of a context menu) and the menu. */
  offset?: number;
  width?: number;
  minWidth?: number;
  maxWidth?: number;
  maxHeight?: number;
  testID?: string;
  children: Child;
}

/** The open menu: a popover against its trigger, or a bottom sheet on a compact screen. */
export function MenuContent(props: MenuContentProps): Child {
  const menu = currentMenu("MenuContent");
  return () =>
    menu.presentation() === "sheet" ? <MenuSheet {...props} /> : <MenuPopover {...props} />;
}

const px = (value: number | undefined) => (value === undefined ? undefined : `${value}px`);

function MenuPopover(props: MenuContentProps): Child {
  return (
    <DropdownMenuContent
      side={props.side ?? "bottom"}
      align={props.align ?? "start"}
      sideOffset={props.offset ?? 4}
      class="w-auto"
      style={{
        width: px(props.width),
        "min-width": px(props.minWidth ?? 180),
        "max-width": px(props.maxWidth),
        "max-height":
          props.maxHeight === undefined
            ? undefined
            : `min(${props.maxHeight}px, var(--available-height))`,
      }}
      data-testid={props.testID}
      // The first item takes focus however the menu opened, as the Host's menus did.
      initialFocus="first-item"
    >
      {props.children}
    </DropdownMenuContent>
  );
}

function MenuSheet(props: MenuContentProps): Child {
  const menu = currentMenu("MenuContent");
  return (
    <Drawer
      open={menu.shown}
      onOpenChange={(next) => {
        if (!next) menu.setOpen(false);
      }}
      swipeDirection="down"
    >
      <DrawerContent side="bottom" showCloseButton={false} class="gap-0" data-testid={props.testID}>
        {props.sheetTitle ? (
          <DrawerHeader>
            <DrawerTitle>{props.sheetTitle}</DrawerTitle>
          </DrawerHeader>
        ) : null}
        <div
          role="menu"
          aria-label={props.sheetTitle}
          class="flex min-h-0 flex-col overflow-y-auto overscroll-contain p-1"
        >
          {props.children}
        </div>
      </DrawerContent>
    </Drawer>
  );
}

/** A sheet's item: a full-width ghost row as tall as a touch target. */
export const SHEET_ITEM_CLASS = cn(
  buttonVariants({ variant: "ghost", size: "default" }),
  "h-auto min-h-11 w-full justify-start gap-2 rounded-md px-2 py-1 text-left font-normal whitespace-normal",
);

interface RowProps {
  disabled: Accessor<boolean>;
  label?: MaybeAccessor<string | undefined>;
  checked?: Accessor<boolean | undefined>;
  class?: Accessor<string | undefined>;
  testID?: string;
  ref?: (element: HTMLElement) => void;
  onChoose: () => void;
  children: Child;
}

/** A row of a sheet: Stoa's ghost Button drawn on a `menuitem`, pressed by click, Enter or Space. */
function SheetRow(props: RowProps): Child {
  return (
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: a choice reads as checked, as in the popover
    <div
      role="menuitem"
      tabIndex={() => (props.disabled() ? -1 : 0)}
      data-slot="button"
      data-variant="ghost"
      data-size="default"
      data-testid={props.testID}
      aria-label={props.label}
      aria-checked={() => {
        const checked = props.checked?.();
        return checked === undefined ? undefined : String(checked);
      }}
      aria-disabled={() => (props.disabled() ? "true" : undefined)}
      data-disabled={() => (props.disabled() ? "" : undefined)}
      class={() => cn(SHEET_ITEM_CLASS, props.class?.())}
      ref={props.ref}
      onClick={() => {
        if (!props.disabled()) props.onChoose();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        event.currentTarget.click();
      }}
    >
      {props.children}
    </div>
  );
}

/** A row in whichever shape the menu has: Stoa's menu item, or a sheet's row. */
function Row(props: RowProps & { destructive?: boolean }): Child {
  const menu = currentMenu("MenuItem");
  return () =>
    menu.presentation() === "sheet" ? (
      <SheetRow {...props} />
    ) : (
      <DropdownMenuItem
        variant={props.destructive ? "destructive" : "default"}
        closeOnClick={false}
        disabled={props.disabled}
        aria-label={props.label}
        aria-checked={() => {
          const checked = props.checked?.();
          return checked === undefined ? undefined : checked ? "true" : "false";
        }}
        data-testid={props.testID}
        class={props.class}
        ref={props.ref}
        onClick={props.onChoose}
      >
        {props.children}
      </DropdownMenuItem>
    );
}

/** A busy mark, an unnamed progress bar as the Pane's other spinners are. */
function Busy(): Child {
  return (
    <div
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={1}
      class="relative z-0 flex min-h-0 min-w-0 shrink-0 flex-col items-center justify-center"
    >
      <LoaderCircle size={16} class="animate-spin motion-reduce:animate-none" />
    </div>
  );
}

export interface MenuItemProps {
  children?: Child;
  onSelect?: () => void;
  disabled?: MaybeAccessor<boolean | undefined>;
  destructive?: boolean;
  /** Whether this row's value is the chosen one: it reads as checked and ends with a check. */
  selected?: MaybeAccessor<boolean | undefined>;
  leading?: Child;
  trailing?: Child;
  status?: MaybeAccessor<ActionStatus | undefined>;
  /** Whether choosing the item closes the menu; on by default. */
  closeOnSelect?: boolean;
  testID?: string;
}

/**
 * One action of the menu: its leading mark (a spinner while pending, a check once done), its label
 * and what ends it (a check when it is the chosen value).
 */
export function MenuItem(props: MenuItemProps): Child {
  const menu = currentMenu("MenuItem");
  const status = () => read(props.status);
  const selected = () => read(props.selected);
  const disabled = () =>
    Boolean(read(props.disabled)) || status() === "pending" || status() === "success";
  const lead = () => {
    if (status() === "pending") return <Busy />;
    if (status() === "success") return <CheckCircle class="size-4 text-[var(--success)]" />;
    return props.leading ?? null;
  };
  const end = () => props.trailing ?? (selected() ? <Check class="text-muted-foreground" /> : null);
  return (
    <Row
      disabled={disabled}
      destructive={props.destructive}
      checked={selected}
      testID={props.testID}
      class={() => (status() === "success" ? "text-[var(--success)]" : undefined)}
      onChoose={() => {
        if (!disabled()) menu.choose(props.onSelect, props.closeOnSelect ?? true);
      }}
    >
      {() => {
        const mark = lead();
        return mark ? (
          <span class="flex size-4 shrink-0 items-center justify-center">{mark}</span>
        ) : null;
      }}
      <span class="min-w-0 flex-1 truncate">{props.children}</span>
      {() => {
        const mark = end();
        return mark ? <span class="ml-auto flex shrink-0 items-center">{mark}</span> : null;
      }}
    </Row>
  );
}

/** A divider between groups of items. */
export function MenuSeparator(): Child {
  const menu = currentMenu("MenuSeparator");
  return () =>
    menu.presentation() === "sheet" ? (
      <hr class="mx-2 my-1 h-px border-0 bg-border" />
    ) : (
      <DropdownMenuSeparator />
    );
}

/**
 * A row whose content the caller draws, such as a subagent with its own action buttons. It is
 * chosen like an item and tells its content whether the pointer is on it or pressing it, so the
 * content can reveal the actions that live on the row.
 */
export function MenuRow(props: {
  children: (state: { active: Accessor<boolean> }) => Child;
  onSelect?: () => void;
  closeOnSelect?: boolean;
  disabled?: MaybeAccessor<boolean | undefined>;
  /** The row's name, which may change while it is drawn. */
  accessibilityLabel?: MaybeAccessor<string>;
  testID?: string;
}): Child {
  const menu = currentMenu("MenuRow");
  const hovered = signal(false);
  const pressed = signal(false);
  const disabled = () => Boolean(read(props.disabled));
  const watchPointer = (row: HTMLElement) => {
    row.addEventListener("pointerenter", () => hovered.set(true));
    row.addEventListener("pointerleave", () => {
      hovered.set(false);
      pressed.set(false);
    });
    row.addEventListener("pointerdown", () => pressed.set(true));
    row.addEventListener("pointerup", () => pressed.set(false));
    row.addEventListener("pointercancel", () => pressed.set(false));
  };
  return (
    <Row
      disabled={disabled}
      label={props.accessibilityLabel}
      testID={props.testID}
      class={() => (menu.presentation() === "sheet" ? "gap-2" : undefined)}
      ref={watchPointer}
      onChoose={() => {
        if (!disabled()) menu.choose(props.onSelect, props.closeOnSelect ?? true);
      }}
    >
      {props.children({ active: () => hovered() || pressed() })}
    </Row>
  );
}
