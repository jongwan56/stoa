/**
 * The Agent Pane's sheets. A modal sheet is a bottom Drawer on phone-sized screens and a Dialog on
 * wider ones, under the same header; a bottom sheet is the Drawer alone, for what only phones show
 * in a sheet. Either closes by its close button, Escape, a press on the dimmed screen and Back, and
 * the Drawer by a swipe down too.
 *
 * A Drawer given heights (shares of the screen) opens at the first and is dragged between them. It
 * is as tall as the largest and slides down by the one it rests at, padding its bottom by as much,
 * so its body ends at the screen's edge and scrolls at every height.
 */
import { isNarrowWindow } from "@stoa/agent-core/constants/layout";
import { text } from "@stoa/agent-core/i18n/text";
import {
  type Accessor,
  type Child,
  computed,
  effect,
  type MaybeAccessor,
  read,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/ui/dialog";
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from "@/ui/drawer";
import { ArrowLeft, Search } from "@/ui/icons";
import { Input } from "@/ui/input";
import { lastInputMethod } from "@/ui/layer";
import type { OpenChangeDetails } from "@/ui/popup";
import { surfaceActive } from "@/ui/surface";
import { paneOverlay } from "./pane-overlay";
import { focusSearchOnOpen, typeIntoPickerSearch } from "./picker-search-focus";

/** While open and on screen, a sheet is an overlay of the Pane: its shortcuts leave keys to it. */
function paneSheet(open: () => boolean) {
  const active = surfaceActive();
  const shown = computed(() => open() && active());
  paneOverlay(shown);
}

/** The header's search field. */
export interface SheetSearch {
  onChange: (value: string) => void;
  onFocus?: () => void;
  onBlur?: () => void;
  /** A new key empties the field. */
  resetKey?: string | number;
  placeholder?: string;
  /** Whether the field takes the cursor as a dialog opens. */
  autoFocus?: boolean;
  testID?: string;
}

/** A sheet's header: its title, a way back, a mark before the title, a line under it, a search. */
export interface SheetHeader {
  title: string;
  subtitle?: Child;
  back?: { onPress: () => void; label?: string; accessibilityLabel?: string };
  leading?: Child;
  search?: SheetSearch;
}

/** How far the Drawer reaches below the screen, so a drag past its top shows no gap. */
const BELOW_SCREEN_REM = 3;

const RESTING_HEIGHTS =
  "data-[side=bottom]:max-h-none data-[side=bottom]:[transform:translateY(calc(var(--drawer-snap-point-offset,0px)+var(--drawer-swipe-movement-y,0px)))] data-[side=bottom]:pb-[calc(env(safe-area-inset-bottom)+3rem+var(--drawer-snap-point-offset,0px))]";

const screenHeight = signal(typeof window === "undefined" ? 0 : window.innerHeight);
if (typeof window !== "undefined")
  window.addEventListener("resize", () => screenHeight.set(window.innerHeight));

/**
 * Heights given as shares of the screen (`"60%"`) in px, counting the part below the screen, and
 * the Drawer's own height: the largest.
 */
function restingHeights(shares: Accessor<readonly string[] | undefined>) {
  return computed(() => {
    const list = shares();
    const screen = screenHeight();
    if (!list?.length || screen <= 0) return null;
    const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    const below = BELOW_SCREEN_REM * rem;
    const points = list.map(
      (share) => `${Math.round((Number.parseFloat(share) / 100) * screen + below)}px`,
    );
    return { points, height: points.at(-1) as string };
  });
}

/**
 * Gives focus back to what held it as the dialog opened, once it closes, unless its caller has moved
 * focus on: the composer takes the cursor back as its controls close.
 */
function returnFocus(open: Accessor<boolean>, inside: () => HTMLElement | undefined) {
  let opener: Element | null = null;
  let wasOpen = false;
  effect(() => {
    const isOpen = open();
    if (isOpen === wasOpen) return;
    wasOpen = isOpen;
    if (isOpen) {
      opener = document.activeElement;
      return;
    }
    const target = opener;
    opener = null;
    // Once the dialog's layer has let go of focus too.
    queueMicrotask(() => {
      const focused = document.activeElement;
      const within = focused === document.body || Boolean(inside()?.contains(focused));
      if (within && target instanceof HTMLElement && target.isConnected) target.focus();
    });
  });
}

/**
 * Gives focus back to what held it as the drawer opened once the drawer has left, even when its
 * caller moved focus as it closed, as Stoa's sheets always have; a finger's tap or swipe that
 * closed it leaves focus where it is. Escape and Back return it too.
 */
function drawerFocus(open: Accessor<boolean>) {
  let opener: Element | null = null;
  /** How this close came about, once known: whether focus goes back. */
  let giveBack: boolean | null = null;
  const byFinger = (event?: Event) => ["touch", "pen"].includes(lastInputMethod(event));
  // Only an opening or a closing counts, not its caller drawing it again.
  const shown = computed(open);
  effect(() => {
    if (shown()) {
      opener = document.activeElement;
      giveBack = null;
    } else if (giveBack === null) {
      // Closed by its caller, as a choice does.
      giveBack = !byFinger();
    }
  });
  return {
    onOpenChange(next: boolean, details: OpenChangeDetails) {
      if (next) return;
      giveBack =
        details.reason === "escape" || details.reason === "back" || !byFinger(details.event);
    },
    left() {
      const target = opener;
      opener = null;
      if (giveBack && target instanceof HTMLElement && target.isConnected)
        target.focus({ preventScroll: true });
    },
  };
}

function SearchField(props: {
  search: Accessor<SheetSearch>;
  ref?: (input: HTMLInputElement) => void;
}) {
  const value = signal("");
  let key = untrack(() => props.search().resetKey);
  effect(() => {
    const next = props.search().resetKey;
    if (next === key) return;
    key = next;
    untrack(() => value.set(""));
  });
  return (
    <div class="relative flex-none px-2 py-2">
      <Search class="pointer-events-none absolute top-1/2 left-4 size-4 -translate-y-1/2 text-muted-foreground" />
      <Input
        ref={(input) => props.ref?.(input)}
        class="pl-8"
        placeholder={() => props.search().placeholder ?? text("common.actions.search")}
        data-testid={() => props.search().testID}
        autocapitalize="none"
        autocorrect="off"
        spellcheck={false}
        value={value}
        onInput={(event) => {
          const next = (event.currentTarget as HTMLInputElement).value;
          value.set(next);
          untrack(props.search).onChange(next);
        }}
        onFocus={() => untrack(props.search).onFocus?.()}
        onBlur={() => untrack(props.search).onBlur?.()}
      />
    </div>
  );
}

function HeaderRow(props: { header: Accessor<SheetHeader>; title: Child }) {
  return (
    <div class="flex min-w-0 items-center gap-2">
      <Show when={() => props.header().back}>
        {(back) => (
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={() =>
              back().accessibilityLabel ?? back().label ?? text("common.actions.back")
            }
            onClick={() => untrack(back).onPress()}
          >
            <ArrowLeft />
          </Button>
        )}
      </Show>
      <Show when={() => props.header().leading}>
        {(leading) => (
          <span class="flex shrink-0 items-center justify-center">{() => leading()}</span>
        )}
      </Show>
      {props.title}
    </div>
  );
}

export interface ModalSheetProps {
  header: MaybeAccessor<SheetHeader>;
  open: MaybeAccessor<boolean>;
  onClose: () => void;
  /** The Drawer's heights as shares of the screen, `["65%", "90%"]` by default. */
  snapPoints?: readonly string[];
  /** Whether the body scrolls; off when the content scrolls itself. */
  scrollable?: boolean;
  /** Replaces the body's own inset and gap. */
  contentClass?: string;
  testID?: string;
  /** The body element, as it is drawn. */
  bodyRef?: (body: HTMLElement) => void;
  children?: Child;
}

const DEFAULT_HEIGHTS = ["65%", "90%"];

/** A bottom Drawer on phone-sized screens and a Dialog on wider ones, under the same header. */
export function ModalSheet(props: ModalSheetProps): Child {
  paneSheet(() => read(props.open));
  return () => (isNarrowWindow() ? <ModalDrawer {...props} /> : <ModalDialog {...props} />);
}

function bodyClass(props: ModalSheetProps, inset: string) {
  return cn(
    "flex min-h-0 flex-1 flex-col gap-4",
    inset,
    props.scrollable !== false && "overflow-y-auto overscroll-contain",
    props.contentClass,
  );
}

function ModalDialog(props: ModalSheetProps): Child {
  const header = computed(() => read(props.header));
  const subtitle = computed(() => header().subtitle);
  const open = () => read(props.open);
  let popup: HTMLElement | undefined;
  let field: HTMLInputElement | undefined;
  returnFocus(open, () => popup);
  return (
    <Dialog open={open} onOpenChange={(next) => next || props.onClose()}>
      <DialogContent
        ref={(element) => {
          popup = element;
        }}
        class="flex flex-col"
        data-testid={props.testID}
        initialFocus={(method) =>
          field?.isConnected && untrack(header).search?.autoFocus && focusSearchOnOpen(method)
            ? field
            : popup
        }
        onKeyDown={(event) => typeIntoPickerSearch(event, field)}
        finalFocus={false}
      >
        <DialogHeader>
          <HeaderRow
            header={header}
            title={
              <DialogTitle class="min-w-0 flex-1 truncate">{() => header().title}</DialogTitle>
            }
          />
          {subtitle}
        </DialogHeader>
        <Show when={() => header().search}>
          {(search) => (
            <SearchField
              search={search}
              ref={(input) => {
                field = input;
              }}
            />
          )}
        </Show>
        <div class={bodyClass(props, "")} ref={(body) => props.bodyRef?.(body)}>
          {props.children}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ModalDrawer(props: ModalSheetProps): Child {
  const header = computed(() => read(props.header));
  const subtitle = computed(() => header().subtitle);
  const heights = restingHeights(() => props.snapPoints ?? DEFAULT_HEIGHTS);
  const open = () => read(props.open);
  const focus = drawerFocus(open);
  let popup: HTMLElement | undefined;
  let field: HTMLInputElement | undefined;
  return (
    <Drawer
      open={open}
      onOpenChange={(next, details) => {
        focus.onOpenChange(next, details);
        if (!next) props.onClose();
      }}
      onOpenChangeComplete={(opened) => opened || focus.left()}
      swipeDirection="down"
      snapPoints={() => heights()?.points}
    >
      <DrawerContent
        side="bottom"
        class={() => cn("gap-0", heights() && RESTING_HEIGHTS)}
        style={() => ({ height: heights()?.height })}
        data-testid={props.testID}
        ref={(element) => {
          popup = element;
        }}
        initialFocus={(method) => {
          if (field?.isConnected)
            return untrack(header).search?.autoFocus && focusSearchOnOpen(method) ? field : popup;
          return method === "keyboard" ? true : popup;
        }}
        onKeyDown={(event) => typeIntoPickerSearch(event, field)}
        finalFocus={false}
      >
        <DrawerHeader>
          <HeaderRow
            header={header}
            title={
              <DrawerTitle class="min-w-0 flex-1 truncate">{() => header().title}</DrawerTitle>
            }
          />
          {subtitle}
        </DrawerHeader>
        <Show when={() => header().search}>
          {(search) => (
            <SearchField
              search={search}
              ref={(input) => {
                field = input;
              }}
            />
          )}
        </Show>
        <div class={bodyClass(props, "px-6 pb-6")} ref={(body) => props.bodyRef?.(body)}>
          {props.children}
        </div>
      </DrawerContent>
    </Drawer>
  );
}

export interface BottomSheetProps {
  open: MaybeAccessor<boolean>;
  onClose: () => void;
  /** Once the sheet has finished leaving, when its content is gone. */
  onClosed?: () => void;
  title: MaybeAccessor<string>;
  /** How many lines the title may take. */
  titleLines?: 1 | 2;
  /** A mark before the title. */
  leading?: MaybeAccessor<Child>;
  /** Heights as shares of the screen; sized by its content without them. */
  snapPoints?: readonly string[];
  bodyClass?: string;
  testID?: string;
  /** The body element, as it is drawn. */
  bodyRef?: (body: HTMLElement) => void;
  children?: Child;
}

/** The bottom Drawer under a title, with a scrolling body that exists only while it is shown. */
export function BottomSheet(props: BottomSheetProps): Child {
  paneSheet(() => read(props.open));
  const heights = restingHeights(() => props.snapPoints);
  const open = () => read(props.open);
  const focus = drawerFocus(open);
  return (
    <Drawer
      open={open}
      onOpenChange={(next, details) => {
        focus.onOpenChange(next, details);
        if (!next) props.onClose();
      }}
      onOpenChangeComplete={(opened) => {
        if (opened) return;
        focus.left();
        props.onClosed?.();
      }}
      swipeDirection="down"
      snapPoints={() => heights()?.points}
    >
      <DrawerContent
        side="bottom"
        class={() => cn("gap-0", heights() && RESTING_HEIGHTS)}
        style={() => ({ height: heights()?.height })}
        data-testid={props.testID}
        finalFocus={false}
      >
        <DrawerHeader>
          <div class="flex min-w-0 items-center gap-2">
            <Show when={() => read(props.leading)}>
              {(leading) => (
                <span class="flex shrink-0 items-center justify-center" aria-hidden="true">
                  {() => leading()}
                </span>
              )}
            </Show>
            <DrawerTitle
              class={cn("min-w-0 flex-1", props.titleLines === 2 ? "line-clamp-2" : "truncate")}
            >
              {() => read(props.title)}
            </DrawerTitle>
          </div>
        </DrawerHeader>
        <div
          class={cn(
            "flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain",
            props.bodyClass,
          )}
          ref={props.bodyRef}
        >
          {props.children}
        </div>
      </DrawerContent>
    </Drawer>
  );
}
