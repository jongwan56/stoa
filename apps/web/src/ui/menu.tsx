/**
 * Menus: a list of actions opened from a trigger (`DropdownMenu`) or at the point of a secondary
 * click (`ContextMenu`). Focus moves through the items with the arrow keys, Home, End and typed
 * letters, and follows the pointer; choosing an item runs it and closes the menu. Submenus open on
 * hover, ArrowRight or Enter and close with ArrowLeft.
 */
import {
  type Accessor,
  type Child,
  createContext,
  effect,
  type MaybeAccessor,
  onCleanup,
  read,
  readContext,
  type Signal,
  signal,
  untrack,
} from "@stoa/view";
import type { JSX } from "@stoa/view/jsx-runtime";
import { cn } from "@/lib/utils";
import { Floating } from "./floating";
import { CheckIcon, ChevronRightIcon } from "./icons";
import {
  createPopup,
  type FocusTarget,
  type Popup,
  PopupProvider,
  type PopupRootProps,
  type TriggerProps,
  triggerProps,
} from "./popup";
import { type Align, type Anchor, pointAnchor, type Side } from "./position";

interface MenuState {
  popup: Popup;
  /** Where a context menu was asked for; menus from a trigger use the trigger. */
  anchor: Signal<Anchor | null>;
  /** The submenu this menu opened from, if any. */
  parent: MenuState | null;
  /** Which item to focus as the menu opens by keyboard. */
  focusOnOpen: Signal<"first" | "last" | null>;
  /** What had focus when a context menu was asked for; it gets focus back as the menu closes. */
  returnFocus: HTMLElement | null;
  /** Opened by a secondary click or long press rather than from a trigger. */
  context: boolean;
}

const MenuContext = createContext<MenuState | null>(null, "menu");

function currentMenu(name: string): MenuState {
  const menu = readContext(MenuContext);
  if (!menu) throw new Error(`${name} must be inside a menu`);
  return menu;
}

type RootProps = PopupRootProps & { children: Child };

function menuRoot(props: RootProps, parent: MenuState | null): MenuState {
  const popup = createPopup(props, { closeWhenInactive: true });
  return {
    popup,
    anchor: signal(null),
    parent,
    focusOnOpen: signal(null),
    returnFocus: null,
    context: false,
  };
}

function provide(menu: MenuState, children: Child): Child {
  return (
    <MenuContext.Provider value={menu}>
      <PopupProvider popup={menu.popup}>{children}</PopupProvider>
    </MenuContext.Provider>
  );
}

export function DropdownMenu(props: RootProps): Child {
  return provide(menuRoot(props, null), props.children);
}

/** Makes its child the menu's trigger: `{(trigger) => <Button {...trigger}>…</Button>}`. */
export function DropdownMenuTrigger(props: {
  children: (trigger: TriggerProps & { onKeyDown: (event: KeyboardEvent) => void }) => Child;
}): Child {
  const menu = currentMenu("DropdownMenuTrigger");
  const base = triggerProps(menu.popup, "menu");
  return props.children({
    ...base,
    "data-slot": "dropdown-menu-trigger",
    onKeyDown: (event: KeyboardEvent) => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      menu.focusOnOpen.set(event.key === "ArrowDown" ? "first" : "last");
      menu.popup.setOpen(true, "trigger", event);
    },
  } as TriggerProps & { onKeyDown: (event: KeyboardEvent) => void });
}

const itemSelector = '[role^="menuitem"]:not([data-disabled])';

function items(list: HTMLElement): HTMLElement[] {
  return [...list.querySelectorAll<HTMLElement>(itemSelector)].filter(
    (item) => item.closest('[role="menu"]') === list,
  );
}

function move(list: HTMLElement, to: "next" | "previous" | "first" | "last"): void {
  const all = items(list);
  if (all.length === 0) return;
  const current = all.indexOf(document.activeElement as HTMLElement);
  let index = 0;
  if (to === "last") index = all.length - 1;
  else if (to === "next") index = current < 0 ? 0 : (current + 1) % all.length;
  else if (to === "previous")
    index = current < 0 ? all.length - 1 : (current - 1 + all.length) % all.length;
  all[index]?.focus();
}

export interface MenuContentProps {
  class?: string;
  style?: JSX.IntrinsicElements["div"]["style"];
  side?: Side;
  align?: Align;
  sideOffset?: number;
  alignOffset?: number;
  "data-testid"?: string;
  "data-slot"?: string;
  /** Where focus goes as the menu opens; the first item by keyboard, the menu itself otherwise. */
  initialFocus?: FocusTarget | "first-item";
  finalFocus?: FocusTarget;
  ref?: (element: HTMLElement) => void;
  children: Child;
}

export function DropdownMenuContent(props: MenuContentProps): Child {
  const menu = currentMenu("DropdownMenuContent");
  const submenu = menu.parent !== null;
  let typed = "";
  let typedAt = 0;
  return (
    <Floating
      popup={menu.popup}
      // A root menu is modal, as Base UI's: the page under it takes no hover or press.
      backdrop={submenu ? undefined : menu.context ? "full" : "trigger"}
      anchor={() => menu.anchor() ?? menu.popup.trigger.peek()}
      side={props.side ?? (submenu ? "right" : "bottom")}
      align={props.align ?? "start"}
      sideOffset={props.sideOffset ?? (submenu ? 0 : 4)}
      alignOffset={props.alignOffset ?? (submenu ? -3 : 0)}
      shiftCrossAxis={submenu}
      finalFocus={() => props.finalFocus ?? menu.returnFocus ?? true}
      initialFocus={(method) => {
        const wanted = untrack(menu.focusOnOpen);
        menu.focusOnOpen.set(null);
        if (props.initialFocus !== undefined && props.initialFocus !== "first-item")
          return props.initialFocus;
        if (wanted || props.initialFocus === "first-item" || method === "keyboard") {
          requestAnimationFrame(() => {
            const list = menu.popup.popup.peek();
            if (list) move(list, wanted === "last" ? "last" : "first");
          });
          return false;
        }
        // Opened by pointer: the menu itself takes focus, so arrows start from the top.
        return menu.popup.popup.peek();
      }}
    >
      {(popupProps) => (
        <div
          role="menu"
          tabIndex={-1}
          data-slot={
            props["data-slot"] ?? (submenu ? "dropdown-menu-sub-content" : "dropdown-menu-content")
          }
          data-testid={props["data-testid"]}
          aria-labelledby={() => menu.popup.trigger()?.id || undefined}
          style={props.style}
          ref={(element) => {
            popupProps.ref(element);
            props.ref?.(element);
          }}
          class={cn(
            submenu
              ? "z-50 w-auto min-w-[96px] max-h-(--available-height) origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-xl bg-popover/90 p-1 text-popover-foreground shadow-layer-popover backdrop-blur-xl backdrop-saturate-150 duration-fast ease-standard outline-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-98 data-closed:animate-out data-closed:fade-out-0 data-closed:duration-instant"
              : "z-50 max-h-(--available-height) w-(--anchor-width) min-w-48 origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-xl bg-popover/90 p-1 text-popover-foreground shadow-layer-popover backdrop-blur-xl backdrop-saturate-150 duration-fast ease-standard outline-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-98 data-closed:animate-out data-closed:duration-instant data-closed:overflow-hidden data-closed:fade-out-0",
            props.class,
          )}
          onKeyDown={(event) => {
            const list = event.currentTarget;
            const key = event.key;
            if (key === "ArrowDown" || key === "ArrowUp" || key === "Home" || key === "End") {
              event.preventDefault();
              move(
                list,
                key === "ArrowDown"
                  ? "next"
                  : key === "ArrowUp"
                    ? "previous"
                    : key === "Home"
                      ? "first"
                      : "last",
              );
            } else if (key === "ArrowLeft" && submenu) {
              event.preventDefault();
              event.stopPropagation();
              menu.popup.setOpen(false, "escape", event);
            } else if (key === "Tab") {
              closeAll(menu, event);
            } else if (key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
              const now = Date.now();
              typed = now - typedAt < 700 ? typed + key.toLowerCase() : key.toLowerCase();
              typedAt = now;
              items(list)
                .find((item) => item.textContent?.trim().toLowerCase().startsWith(typed))
                ?.focus();
            }
          }}
          onPointerLeave={(event) => {
            // The highlight follows the pointer and leaves with it.
            const list = event.currentTarget;
            if (event.pointerType !== "touch" && list.contains(document.activeElement))
              list.focus({ preventScroll: true });
          }}
        >
          {props.children}
        </div>
      )}
    </Floating>
  );
}

function closeAll(menu: MenuState, event: Event): void {
  for (let current: MenuState | null = menu; current; current = current.parent)
    current.popup.setOpen(false, "item", event);
}

/**
 * Every menu row's look, whatever it does: a 32px row with 8px corners (44px on compact and touch
 * screens), filled while it has focus.
 */
const menuRowClass =
  "relative flex cursor-default items-center gap-2 rounded-md py-1 min-h-8 touch:min-h-(--size-touch-target) text-control outline-hidden select-none focus:bg-interactive-hover focus:text-foreground focus:**:text-foreground data-inset:pl-8 data-disabled:pointer-events-none data-disabled:opacity-[var(--disabled-opacity)] [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4";

/** A menu item's look. */
export const menuItemClass = cn(
  menuRowClass,
  "group/dropdown-menu-item px-2 data-[variant=destructive]:text-foreground",
);

const checkableClass = cn(menuRowClass, "pr-8 pl-2");

interface ItemBase {
  class?: MaybeAccessor<string | undefined>;
  disabled?: MaybeAccessor<boolean>;
  inset?: boolean;
  /** Whether choosing the item closes the menu; on by default. */
  closeOnClick?: boolean;
  onClick?: (event: MouseEvent) => void;
  "data-testid"?: string;
  "aria-label"?: MaybeAccessor<string | undefined>;
  /** A plain item that reads as a choice: whether its value is the chosen one. */
  "aria-checked"?: MaybeAccessor<"true" | "false" | undefined>;
  ref?: (element: HTMLElement) => void;
  children?: Child;
}

interface ItemProps extends ItemBase {
  role: "menuitem" | "menuitemcheckbox" | "menuitemradio";
  slot: string;
  baseClass: string;
  variant?: "default" | "destructive";
  checked?: Accessor<boolean>;
  extra?: Record<string, unknown>;
}

function Item(props: ItemProps): Child {
  const menu = currentMenu("DropdownMenuItem");
  const disabled = () => read(props.disabled ?? false);
  const activate = (event: MouseEvent) => {
    if (disabled()) return;
    props.onClick?.(event);
    if (props.closeOnClick !== false && !event.defaultPrevented) closeAll(menu, event);
  };
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the role is a menu item role
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: the role is a menu item role
    <div
      role={props.role}
      tabIndex={-1}
      data-slot={props.slot}
      data-variant={props.variant}
      data-inset={props.inset ? "" : undefined}
      data-testid={props["data-testid"]}
      aria-label={props["aria-label"]}
      data-disabled={() => (disabled() ? "" : undefined)}
      aria-disabled={() => (disabled() ? "true" : undefined)}
      aria-checked={
        props.checked
          ? () => (props.checked?.() ? "true" : "false")
          : () => read(props["aria-checked"])
      }
      data-checked={props.checked ? () => (props.checked?.() ? "" : undefined) : undefined}
      data-unchecked={props.checked ? () => (props.checked?.() ? undefined : "") : undefined}
      {...(props.extra ?? {})}
      class={() => cn(props.baseClass, read(props.class))}
      ref={props.ref}
      onClick={activate}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        event.currentTarget.click();
      }}
      onPointerMove={(event) => {
        if (event.pointerType === "touch" || disabled()) return;
        const item = event.currentTarget;
        if (document.activeElement !== item) item.focus({ preventScroll: true });
      }}
      onFocus={(event) => event.currentTarget.setAttribute("data-highlighted", "")}
      onBlur={(event) => event.currentTarget.removeAttribute("data-highlighted")}
    >
      {props.children}
    </div>
  );
}

export function DropdownMenuItem(props: ItemBase & { variant?: "default" | "destructive" }): Child {
  return (
    <Item
      {...props}
      role="menuitem"
      slot="dropdown-menu-item"
      baseClass={menuItemClass}
      variant={props.variant ?? "default"}
    />
  );
}

export function DropdownMenuCheckboxItem(
  props: ItemBase & {
    checked: MaybeAccessor<boolean>;
    onCheckedChange?: (checked: boolean) => void;
  },
): Child {
  const checked = () => read(props.checked);
  return (
    <Item
      {...props}
      role="menuitemcheckbox"
      slot="dropdown-menu-checkbox-item"
      baseClass={checkableClass}
      checked={checked}
      closeOnClick={props.closeOnClick ?? false}
      onClick={(event) => {
        props.onClick?.(event);
        props.onCheckedChange?.(!untrack(checked));
      }}
    >
      <span
        class="pointer-events-none absolute right-2 flex items-center justify-center"
        data-slot="dropdown-menu-checkbox-item-indicator"
      >
        {() => (checked() ? <CheckIcon /> : null)}
      </span>
      {props.children}
    </Item>
  );
}

interface RadioGroupState {
  value: Accessor<string | undefined>;
  select: (value: string) => void;
}

const RadioGroupContext = createContext<RadioGroupState | null>(null, "menu-radio-group");

export function DropdownMenuRadioGroup(props: {
  value?: MaybeAccessor<string | undefined>;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  children: Child;
}): Child {
  const local = signal(props.defaultValue);
  const state: RadioGroupState = {
    value: () => (props.value === undefined ? local() : read(props.value)),
    select: (value) => {
      local.set(value);
      props.onValueChange?.(value);
    },
  };
  return (
    <RadioGroupContext.Provider value={state}>
      {/* biome-ignore lint/a11y/useSemanticElements: a menu groups its items with role="group" */}
      <div role="group" data-slot="dropdown-menu-radio-group">
        {props.children}
      </div>
    </RadioGroupContext.Provider>
  );
}

export function DropdownMenuRadioItem(props: ItemBase & { value: string }): Child {
  const group = readContext(RadioGroupContext);
  if (!group) throw new Error("DropdownMenuRadioItem must be inside DropdownMenuRadioGroup");
  const checked = () => group.value() === props.value;
  return (
    <Item
      {...props}
      role="menuitemradio"
      slot="dropdown-menu-radio-item"
      baseClass={checkableClass}
      checked={checked}
      closeOnClick={props.closeOnClick ?? false}
      onClick={(event) => {
        props.onClick?.(event);
        group.select(props.value);
      }}
    >
      <span
        class="pointer-events-none absolute right-2 flex items-center justify-center"
        data-slot="dropdown-menu-radio-item-indicator"
      >
        {() => (checked() ? <CheckIcon /> : null)}
      </span>
      {props.children}
    </Item>
  );
}

export function DropdownMenuGroup(props: { class?: string; children: Child }): Child {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a menu groups its items with role="group"
    <div role="group" data-slot="dropdown-menu-group" class={props.class}>
      {props.children}
    </div>
  );
}

export function DropdownMenuLabel(props: {
  class?: string;
  inset?: boolean;
  children: Child;
}): Child {
  return (
    <div
      data-slot="dropdown-menu-label"
      data-inset={props.inset ? "" : undefined}
      class={cn(
        "px-2 py-1 text-caption font-medium text-muted-foreground data-inset:pl-8",
        props.class,
      )}
    >
      {props.children}
    </div>
  );
}

export function DropdownMenuSeparator(props: { class?: string }): Child {
  return (
    <hr
      data-slot="dropdown-menu-separator"
      class={cn("mx-2 my-1 h-px border-0 bg-border", props.class)}
    />
  );
}

export function DropdownMenuShortcut(props: { class?: string; children: Child }): Child {
  return (
    <span
      data-slot="dropdown-menu-shortcut"
      class={cn(
        "ml-auto pl-6 text-caption text-muted-foreground tabular-nums group-focus/dropdown-menu-item:text-foreground",
        props.class,
      )}
    >
      {props.children}
    </span>
  );
}

/** A submenu: its trigger is an item of the parent menu and its content opens beside it. */
export function DropdownMenuSub(props: RootProps): Child {
  const parent = currentMenu("DropdownMenuSub");
  return provide(menuRoot(props, parent), props.children);
}

const HOVER_OPEN_DELAY = 100;

export function DropdownMenuSubTrigger(props: {
  "data-testid"?: string;
  class?: string;
  inset?: boolean;
  disabled?: MaybeAccessor<boolean>;
  children: Child;
}): Child {
  const menu = currentMenu("DropdownMenuSubTrigger");
  const disabled = () => read(props.disabled ?? false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));
  const open = (event: Event, focus: "first" | null) => {
    if (disabled()) return;
    menu.focusOnOpen.set(focus);
    menu.popup.setOpen(true, "trigger", event);
  };
  return (
    <div
      role="menuitem"
      tabIndex={-1}
      aria-haspopup="menu"
      aria-expanded={() => (menu.popup.open() ? "true" : "false")}
      data-popup-open={() => (menu.popup.open() ? "" : undefined)}
      data-open={() => (menu.popup.open() ? "" : undefined)}
      data-disabled={() => (disabled() ? "" : undefined)}
      data-slot="dropdown-menu-sub-trigger"
      data-testid={props["data-testid"]}
      aria-disabled={() => (disabled() ? "true" : undefined)}
      data-inset={props.inset ? "" : undefined}
      ref={(element) => {
        menu.popup.trigger.set(element);
        onCleanup(() => {
          if (menu.popup.trigger.peek() === element) menu.popup.trigger.set(null);
        });
      }}
      class={cn(
        menuRowClass,
        "px-2 data-popup-open:bg-interactive-selected data-popup-open:text-foreground data-open:bg-interactive-selected data-open:text-foreground",
        props.class,
      )}
      onClick={(event) => open(event, null)}
      onKeyDown={(event) => {
        if (event.key === "ArrowRight" || event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          event.stopPropagation();
          open(event, "first");
        }
      }}
      onPointerMove={(event) => {
        if (event.pointerType === "touch" || disabled()) return;
        const item = event.currentTarget;
        if (document.activeElement !== item && !menu.popup.open())
          item.focus({ preventScroll: true });
        if (!menu.popup.open() && timer === undefined)
          timer = setTimeout(() => {
            timer = undefined;
            open(event, null);
          }, HOVER_OPEN_DELAY);
      }}
      onPointerLeave={() => {
        clearTimeout(timer);
        timer = undefined;
      }}
    >
      {props.children}
      <ChevronRightIcon class="ml-auto" />
    </div>
  );
}

/** A submenu's list, beside its trigger. */
export function DropdownMenuSubContent(props: MenuContentProps): Child {
  return <DropdownMenuContent {...props} />;
}

/** The menu a secondary click opens, at the point of the click. */
export function ContextMenu(props: RootProps): Child {
  const menu = menuRoot(props, null);
  menu.context = true;
  return provide(menu, props.children);
}

export interface ContextMenuTriggerProps {
  /** Whether a held touch opens the menu, as a secondary click does; on by default. */
  longPress?: boolean;
  /** Leaves secondary clicks to the page. */
  disabled?: MaybeAccessor<boolean>;
  children: (trigger: {
    ref: (element: HTMLElement) => void;
    "data-app-context-menu": string;
  }) => Child;
}

const LONG_PRESS_MS = 500;

export function ContextMenuTrigger(props: ContextMenuTriggerProps): Child {
  const menu = currentMenu("ContextMenuTrigger");
  const bind = (element: HTMLElement) => {
    menu.popup.trigger.set(element);
    const openAt = (x: number, y: number, event: Event) => {
      // The area a context menu opens from is rarely focusable itself, so focus returns to what
      // had it, such as a terminal's input.
      const active = document.activeElement;
      menu.returnFocus = active instanceof HTMLElement && active !== document.body ? active : null;
      menu.anchor.set(pointAnchor(x, y, element));
      menu.popup.setOpen(true, "trigger", event);
    };
    const onContextMenu = (event: MouseEvent) => {
      if (read(props.disabled ?? false)) return;
      event.preventDefault();
      openAt(event.clientX, event.clientY, event);
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let held = false;
    const onTouchStart = (event: TouchEvent) => {
      const touch = event.touches[0];
      held = false;
      if (props.longPress === false || !touch || read(props.disabled ?? false)) return;
      const { clientX, clientY } = touch;
      timer = setTimeout(() => {
        held = true;
        openAt(clientX, clientY, event);
      }, LONG_PRESS_MS);
    };
    const cancel = () => clearTimeout(timer);
    // Lifting the finger that held the menu open must not also press the trigger.
    const onTouchEnd = (event: TouchEvent) => {
      cancel();
      if (held) event.preventDefault();
      held = false;
    };
    element.addEventListener("contextmenu", onContextMenu);
    element.addEventListener("touchstart", onTouchStart, { passive: true });
    element.addEventListener("touchmove", cancel, { passive: true });
    element.addEventListener("touchend", onTouchEnd);
    element.addEventListener("touchcancel", cancel);
    onCleanup(() => {
      cancel();
      element.removeEventListener("contextmenu", onContextMenu);
      element.removeEventListener("touchstart", onTouchStart);
      element.removeEventListener("touchmove", cancel);
      element.removeEventListener("touchend", onTouchEnd);
      element.removeEventListener("touchcancel", cancel);
      if (menu.popup.trigger.peek() === element) menu.popup.trigger.set(null);
    });
  };
  effect(() => {
    if (!menu.popup.open()) menu.anchor.set(null);
  });
  return props.children({ ref: bind, "data-app-context-menu": "" });
}

export { DropdownMenuContent as ContextMenuContent, DropdownMenuItem as ContextMenuItem };
