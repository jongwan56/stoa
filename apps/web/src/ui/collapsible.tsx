/**
 * A section its trigger opens and closes in place. The panel exists only while open, and while it
 * animates closed with `data-ending-style`.
 */
import {
  type Accessor,
  type Child,
  createContext,
  type MaybeAccessor,
  read,
  readContext,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import type { JSX } from "@stoa/view/jsx-runtime";
import { cn } from "@/lib/utils";
import { uniqueId } from "./popup";
import { type Presence, presence } from "./presence";

interface CollapsibleState {
  open: Accessor<boolean>;
  toggle: (event: Event) => void;
  disabled: Accessor<boolean>;
  panelId: string;
  presence: Presence;
}

const CollapsibleContext = createContext<CollapsibleState | null>(null, "collapsible");

function currentCollapsible(name: string): CollapsibleState {
  const state = readContext(CollapsibleContext);
  if (!state) throw new Error(`${name} must be inside a Collapsible`);
  return state;
}

export type CollapsibleProps = Omit<JSX.IntrinsicElements["div"], "class" | "children"> & {
  /** Controls the state; without it the section keeps its own, starting at `defaultOpen`. */
  open?: MaybeAccessor<boolean>;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean, event: Event) => void;
  disabled?: MaybeAccessor<boolean | undefined>;
  class?: MaybeAccessor<string | undefined>;
  children?: Child;
};

export function Collapsible(props: CollapsibleProps): Child {
  const {
    open,
    defaultOpen = false,
    onOpenChange,
    disabled,
    class: className,
    children,
    ...rest
  } = props;
  const local = signal(defaultOpen);
  const isOpen = () => (open === undefined ? local() : read(open));
  const isDisabled = () => Boolean(read(disabled));
  const state: CollapsibleState = {
    open: isOpen,
    disabled: isDisabled,
    panelId: uniqueId("collapsible-panel"),
    presence: presence(isOpen),
    toggle(event) {
      if (untrack(isDisabled)) return;
      const next = !untrack(isOpen);
      onOpenChange?.(next, event);
      if (open === undefined) local.set(next);
    },
  };
  return (
    <CollapsibleContext.Provider value={state}>
      <div
        data-slot="collapsible"
        {...rest}
        data-open={() => (isOpen() ? "" : undefined)}
        data-closed={() => (isOpen() ? undefined : "")}
        data-disabled={() => (isDisabled() ? "" : undefined)}
        class={() => read(className)}
      >
        {children}
      </div>
    </CollapsibleContext.Provider>
  );
}

export interface CollapsibleTriggerProps {
  type: "button";
  "data-slot": string;
  "aria-expanded": Accessor<"true" | "false">;
  "aria-controls": Accessor<string | undefined>;
  "data-panel-open": Accessor<string | undefined>;
  disabled: Accessor<boolean>;
  onClick: (event: MouseEvent) => void;
}

/**
 * The button that opens and closes the section. Without `render` it is a plain button around its
 * children; with it, spread the props onto your own control: `render={(t) => <Button {...t}>…</Button>}`.
 */
export function CollapsibleTrigger(
  props: Omit<JSX.IntrinsicElements["button"], "class" | "children"> & {
    class?: MaybeAccessor<string | undefined>;
    render?: (trigger: CollapsibleTriggerProps) => Child;
    children?: Child;
  },
): Child {
  const state = currentCollapsible("CollapsibleTrigger");
  const trigger: CollapsibleTriggerProps = {
    type: "button",
    "data-slot": "collapsible-trigger",
    "aria-expanded": () => (state.open() ? "true" : "false"),
    "aria-controls": () => (state.open() ? state.panelId : undefined),
    "data-panel-open": () => (state.open() ? "" : undefined),
    disabled: state.disabled,
    onClick: (event) => state.toggle(event),
  };
  if (props.render) return props.render(trigger);
  const { render: _render, class: className, children, onClick, ...rest } = props;
  return (
    <button
      {...rest}
      {...trigger}
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented) trigger.onClick(event);
      }}
      class={() => read(className)}
    >
      {children}
    </button>
  );
}

export function CollapsibleContent(
  props: Omit<JSX.IntrinsicElements["div"], "class" | "children"> & {
    class?: MaybeAccessor<string | undefined>;
    children?: Child;
  },
): Child {
  const state = currentCollapsible("CollapsibleContent");
  const { class: className, children, ref, ...rest } = props;
  return (
    <Show when={state.presence.mounted}>
      <div
        data-slot="collapsible-content"
        {...rest}
        id={state.panelId}
        style={{ "--collapsible-panel-height": "auto", "--collapsible-panel-width": "auto" }}
        ref={(element) => {
          state.presence.attach(element);
          ref?.(element);
        }}
        // Reduced motion drops any animation the content is given.
        class={() =>
          cn("motion-reduce:animate-none motion-reduce:transition-none", read(className))
        }
      >
        {children}
      </div>
    </Show>
  );
}
