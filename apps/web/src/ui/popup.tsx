/**
 * The state and parts shared by Stoa's popups (dialogs, drawers, popovers, menus, lists): who
 * opens and closes them, their layer in the stack, the trigger's ARIA state, focus on open and on
 * close, and presence while they animate.
 */
import {
  type Accessor,
  type Child,
  createContext,
  effect,
  getOwner,
  type MaybeAccessor,
  onCleanup,
  read,
  readContext,
  runWithOwner,
  type Signal,
  signal,
  untrack,
} from "@stoa/view";
import { type DismissReason, Layer, lastInputMethod, type OpenMethod, tabbables } from "./layer";
import { type Presence, presence } from "./presence";
import { surfaceActive } from "./surface";

export type ChangeReason = DismissReason | "imperative";

export interface OpenChangeDetails {
  reason: ChangeReason;
  event?: Event;
  /** Keeps the popup in its current state. */
  cancel(): void;
  readonly isCanceled: boolean;
}

export interface PopupRootProps {
  /** Controls the open state; without it the popup keeps its own, starting at `defaultOpen`. */
  open?: MaybeAccessor<boolean>;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean, details: OpenChangeDetails) => void;
}

export interface PopupOptions {
  modal?: boolean;
  /** Whether Escape closes the popup. */
  escape?: boolean;
  outsidePress?: boolean | ((event: Event) => boolean);
  /** Whether the platform's Back closes the popup. */
  back?: boolean;
  /** Close when the surface is hidden, as lists do. */
  closeWhenInactive?: boolean;
}

let nextId = 0;
export function uniqueId(prefix: string): string {
  return `${prefix}-${++nextId}`;
}

export interface Popup {
  readonly id: string;
  readonly open: Accessor<boolean>;
  setOpen(open: boolean, reason: ChangeReason, event?: Event): void;
  readonly trigger: Signal<HTMLElement | null>;
  /** The element that holds focus and counts as the popup for outside presses. */
  readonly popup: Signal<HTMLElement | null>;
  /** Further elements that count as inside, such as a positioner or a backdrop. */
  readonly parts: Set<Element>;
  readonly layer: Layer;
  readonly presence: Presence;
  /** How the popup was last opened. */
  readonly openMethod: Accessor<OpenMethod>;
  readonly titleId: Signal<string | undefined>;
  readonly descriptionId: Signal<string | undefined>;
}

export const PopupContext = createContext<Popup | null>(null, "popup");
const ParentLayer = createContext<Layer | null>(null, "parent-layer");

export function currentPopup(name: string): Popup {
  const popup = readContext(PopupContext);
  if (!popup) throw new Error(`${name} must be inside its popup root`);
  return popup;
}

/** Creates a popup's state in the current scope. */
export function createPopup(props: PopupRootProps, options: PopupOptions = {}): Popup {
  const local = signal(props.defaultOpen ?? false);
  const active = surfaceActive();
  const controlled = props.open !== undefined;
  const open = () => {
    const wanted = controlled ? read(props.open as MaybeAccessor<boolean>) : local();
    return wanted && (!options.closeWhenInactive || active());
  };
  const method = signal<OpenMethod>("mouse");
  const trigger = signal<HTMLElement | null>(null);
  const popupElement = signal<HTMLElement | null>(null);
  const parts = new Set<Element>();

  /** Whether the opening that is under way already told how it opened. */
  let methodKnown = false;
  const setOpen = (next: boolean, reason: ChangeReason, event?: Event) => {
    if (untrack(open) === next) return;
    let canceled = false;
    const details: OpenChangeDetails = {
      reason,
      event,
      cancel() {
        canceled = true;
      },
      get isCanceled() {
        return canceled;
      },
    };
    if (next) {
      method.set(lastInputMethod(event));
      methodKnown = true;
    }
    props.onOpenChange?.(next, details);
    if (!canceled && !controlled) local.set(next);
    // An owner that kept the popup closed leaves the next opening to tell its own way.
    methodKnown = false;
    if (canceled) layer.closedByBack = false;
  };

  const layer = new Layer({
    parent: readContext(ParentLayer),
    modal: options.modal,
    escape: options.escape,
    outsidePress: options.outsidePress,
    back: options.back,
    elements: () => [popupElement(), ...parts],
    trigger: () => trigger.peek(),
    dismiss: (reason, event) => setOpen(false, reason, event),
  });

  effect(() => {
    if (open()) {
      // A popup its owner opened learns how from the input that led to it.
      if (controlled && !methodKnown) untrack(() => method.set(lastInputMethod()));
      methodKnown = false;
      layer.open();
    } else layer.close();
  });
  onCleanup(() => layer.close());

  return {
    id: uniqueId("popup"),
    open,
    setOpen,
    trigger,
    popup: popupElement,
    parts,
    layer,
    presence: presence(open),
    openMethod: method,
    titleId: signal<string | undefined>(undefined),
    descriptionId: signal<string | undefined>(undefined),
  };
}

/** Provides the popup to its parts and makes layers opened inside it its children. */
export function PopupProvider(props: { popup: Popup; children: Child }): Child {
  return (
    <PopupContext.Provider value={props.popup}>
      <ParentLayer.Provider value={props.popup.layer}>{props.children}</ParentLayer.Provider>
    </PopupContext.Provider>
  );
}

export interface TriggerProps {
  ref: (element: HTMLElement) => void;
  "aria-haspopup": string;
  "aria-expanded": Accessor<"true" | "false">;
  "aria-controls": Accessor<string | undefined>;
  "data-popup-open": Accessor<string | undefined>;
  onClick: (event: MouseEvent) => void;
}

/** The props that make an element open and close `popup` when pressed. */
export function triggerProps(popup: Popup, haspopup = "dialog"): TriggerProps {
  return {
    ref: (element) => {
      popup.trigger.set(element);
      onCleanup(() => {
        if (popup.trigger.peek() === element) popup.trigger.set(null);
      });
    },
    "aria-haspopup": haspopup,
    "aria-expanded": () => (popup.open() ? "true" : "false"),
    "aria-controls": () => (popup.open() ? popup.id : undefined),
    "data-popup-open": () => (popup.open() ? "" : undefined),
    onClick: (event) => {
      if ((event.currentTarget as HTMLButtonElement).disabled) return;
      popup.setOpen(!untrack(popup.open), "trigger", event);
    },
  };
}

export type FocusTarget = boolean | HTMLElement | null | undefined;

export interface FocusOptions {
  /** Where focus goes as the popup opens: an element, `true` for the first control, `false` to leave it. */
  initialFocus?: FocusTarget | ((method: OpenMethod) => FocusTarget);
  /** Where focus goes as the popup closes: `true` for the trigger, `false` to leave it. */
  /** Where focus goes as the popup closes; a function is asked with how it closed. */
  finalFocus?: FocusTarget | ((method: OpenMethod) => FocusTarget);
}

/**
 * Registers `element` as the popup and moves focus into it as it opens and back out as it closes.
 * Call from the popup element's `ref`.
 */
export function attachPopup(popup: Popup, element: HTMLElement, focus: FocusOptions = {}): void {
  popup.popup.set(element);
  popup.presence.attach(element);
  element.id ||= popup.id;
  const owner = getOwner();
  const previous = document.activeElement as HTMLElement | null;
  const initialFocus = focus.initialFocus;
  if (initialFocus !== false)
    requestAnimationFrame(() => {
      if (!untrack(popup.open) || element.contains(document.activeElement)) return;
      // Asked once the popup is in place, when how it opened is known.
      const initial =
        typeof initialFocus === "function"
          ? initialFocus(untrack(popup.openMethod))
          : (initialFocus ?? true);
      if (initial === false) return;
      const target = initial instanceof HTMLElement ? initial : (tabbables(element)[0] ?? element);
      if (target === element && !element.hasAttribute("tabindex")) element.tabIndex = -1;
      target.focus({ preventScroll: true });
    });

  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    // Asked with how the popup closed, as Base UI does.
    const final =
      typeof focus.finalFocus === "function"
        ? focus.finalFocus(lastInputMethod())
        : (focus.finalFocus ?? true);
    if (final === false || popup.layer.closedByBack) return;
    const active = document.activeElement;
    // Leave focus where the user put it; return it only from inside the popup or from nowhere.
    if (active && active !== document.body && !element.contains(active)) return;
    const target =
      final instanceof HTMLElement
        ? final
        : (popup.trigger.peek() ?? (previous?.isConnected ? previous : null));
    target?.focus({ preventScroll: true });
  };
  runWithOwner(owner, () => {
    effect(() => {
      if (!popup.open()) restore();
    });
    onCleanup(() => {
      restore();
      if (popup.popup.peek() === element) popup.popup.set(null);
    });
  });
}

/**
 * Registers a further element of the popup: one `inside` it counts as the popup for outside
 * presses (a positioner); an `animated` one follows its open and closed states (a backdrop).
 */
export function attachPart(
  popup: Popup,
  element: Element,
  options: { inside?: boolean; animated?: boolean } = {},
): void {
  if (options.inside ?? true) {
    popup.parts.add(element);
    onCleanup(() => popup.parts.delete(element));
  }
  if (options.animated ?? true) popup.presence.attach(element);
}
