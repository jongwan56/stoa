import {
  type Accessor,
  type Child,
  effect,
  type MaybeAccessor,
  onCleanup,
  Portal,
  read,
  signal,
} from "@stoa/view";
import type { JSX } from "@stoa/view/jsx-runtime";
import { Button } from "@/ui/button";
import { registerFloatingRegion } from "@/ui/layer";
import { cn } from "../lib/utils";

export type ToastPlacement = "desktop" | "top";

/** Plain text, or a sentence with a single truncatable subject so its action wording stays intact. */
export type ToastMessage = string | { before: string; subject: string; after: string };

interface Toast {
  message: ToastMessage;
  label?: string;
  run?: () => void;
  duration: number;
}

function messageText(message: ToastMessage): string {
  return typeof message === "string"
    ? message
    : `${message.before}${message.subject}${message.after}`;
}

function cardSurfaceClass(placement: ToastPlacement): string {
  return cn(
    "pointer-events-auto max-w-[min(28rem,100%)] rounded-xl bg-popover/90 text-foreground shadow-layer-popover backdrop-blur-xl backdrop-saturate-150 animate-in duration-fast ease-emphasized fade-in-0",
    placement === "top" ? "slide-in-from-top-2" : "slide-in-from-bottom-2",
  );
}

export function appToast() {
  const current = signal<Toast | null>(null);
  const dismiss = () => current.set(null);
  const paused = signal(false);
  let timing: { toast: Toast; remaining: number } | undefined;
  effect(() => {
    const toast = current();
    if (!toast) {
      timing = undefined;
      return;
    }
    if (timing?.toast !== toast) timing = { toast, remaining: toast.duration };
    if (paused()) return;
    const clock = timing;
    const started = performance.now();
    const timer = window.setTimeout(dismiss, clock.remaining);
    onCleanup(() => {
      window.clearTimeout(timer);
      clock.remaining = Math.max(0, clock.remaining - (performance.now() - started));
    });
  });
  return {
    current,
    dismiss,
    setPaused: (value: boolean) => paused.set(value),
    show(message: ToastMessage, label?: string, run?: () => void, duration = 6_000) {
      current.set({ message, label, run, duration });
    },
  };
}

/**
 * The app's single viewport-level toast stack, portaled above open Drawers and Dialogs so
 * notifications never trap inside a narrow Drawer or hide behind a modal backdrop.
 */
export function AppToastViewport(props: {
  placement: MaybeAccessor<ToastPlacement>;
  /** Extra right inset on desktop when a docked trailing panel sits beside the stage. */
  rightOffset?: MaybeAccessor<number>;
  children?: Child;
}): Child {
  return (
    <Portal>
      <aside
        ref={(element) => {
          onCleanup(registerFloatingRegion(element));
        }}
        data-slot="app-toast-viewport"
        data-placement={() => read(props.placement)}
        class={() =>
          cn(
            "pointer-events-none fixed right-[max(var(--spacing-4),env(safe-area-inset-right))] left-[max(var(--spacing-4),env(safe-area-inset-left))] z-60 flex flex-col gap-2",
            read(props.placement) === "top"
              ? "top-[calc(env(safe-area-inset-top)+var(--spacing-2))] items-center"
              : "bottom-[max(var(--spacing-4),env(safe-area-inset-bottom))] items-end",
          )
        }
        style={() => {
          const offset = read(props.placement) === "desktop" ? (read(props.rightOffset) ?? 0) : 0;
          return offset > 0
            ? { right: `calc(env(safe-area-inset-right) + ${offset}px + var(--spacing-4))` }
            : undefined;
        }}
      >
        {props.children}
      </aside>
    </Portal>
  );
}

/** Shared translucent surface and motion for app-wide floating notices inside `AppToastViewport`. */
export function AppToastCard(
  props: Omit<JSX.IntrinsicElements["div"], "class" | "children"> & {
    placement: MaybeAccessor<ToastPlacement>;
    class?: MaybeAccessor<string | undefined>;
    children?: Child;
  },
): Child {
  const { placement, class: className, children, ...rest } = props;
  return (
    <div {...rest} class={() => cn(cardSurfaceClass(read(placement)), read(className))}>
      {children}
    </div>
  );
}

export function AppToast(props: {
  toast: Accessor<Toast | null>;
  dismiss: () => void;
  placement: MaybeAccessor<ToastPlacement>;
  setPaused(value: boolean): void;
}): Child {
  return (
    <>
      <div class="sr-only" role="status">
        {() => {
          const toast = props.toast();
          return toast ? messageText(toast.message) : undefined;
        }}
      </div>
      {() => {
        const toast = props.toast();
        if (!toast) return null;
        let hovered = false;
        let focused = false;
        const updatePause = () => props.setPaused(hovered || focused);
        onCleanup(() => props.setPaused(false));
        return (
          <AppToastCard
            placement={props.placement}
            data-slot="app-toast"
            onPointerEnter={(event) => {
              if (event.pointerType === "touch") return;
              hovered = true;
              updatePause();
            }}
            onPointerLeave={() => {
              hovered = false;
              updatePause();
            }}
            onFocusIn={() => {
              focused = true;
              updatePause();
            }}
            onFocusOut={(event) => {
              if (
                event.relatedTarget instanceof Node &&
                event.currentTarget.contains(event.relatedTarget)
              )
                return;
              focused = false;
              updatePause();
            }}
            class="flex min-w-0 items-center gap-2 px-3 py-2 text-meta"
          >
            {typeof toast.message === "string" ? (
              <span class="min-w-0 [overflow-wrap:anywhere]" aria-hidden="true">
                {toast.message}
              </span>
            ) : (
              <span class="flex min-w-0 items-baseline" aria-hidden="true">
                {toast.message.before ? (
                  <span class="shrink-0 whitespace-pre">{toast.message.before}</span>
                ) : null}
                <span class="min-w-0 truncate">{toast.message.subject}</span>
                {toast.message.after ? (
                  <span class="shrink-0 whitespace-pre">{toast.message.after}</span>
                ) : null}
              </span>
            )}
            {toast.label && toast.run ? (
              <Button
                variant="link"
                size="sm"
                class="shrink-0"
                onClick={() => {
                  props.dismiss();
                  toast.run?.();
                }}
              >
                {toast.label}
              </Button>
            ) : null}
          </AppToastCard>
        );
      }}
    </>
  );
}
