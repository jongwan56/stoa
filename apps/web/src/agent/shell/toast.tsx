import { text } from "@stoa/agent-core/i18n/text";
import { toErrorMessage } from "@stoa/agent-core/request-error";
import type { ShownToast, Toaster, ToastOptions, ToastTone } from "@stoa/agent-core/toast";
import {
  type Accessor,
  type Child,
  computed,
  effect,
  For,
  onCleanup,
  Show,
  type Signal,
  signal,
  untrack,
} from "@stoa/view";
import { cn } from "@/lib/utils";
import type { Icon } from "@/ui/icon";
import { AlertTriangle, CheckCircle2, CircleX, Info, X } from "@/ui/icons";
import { surfaceActive } from "@/ui/surface";
import { ICON_BUTTON_GLYPH_SIZE, IconButton } from "../controls/icon-button";
import { LoadingSpinner } from "../display/loading-spinner";

export type { Toaster };

const SHOWN_MS = 3_200;
const FADE_MS = 150;
const MAX_VISIBLE = 3;
const MARK_SIZE = 18;

interface ErrorToast extends ShownToast {
  repetition: Signal<number>;
}

/** Errors keep their slots, and the latest other message can use any remaining room. */
export interface Toasts {
  errors: Accessor<readonly ErrorToast[]>;
  notice: Accessor<ShownToast | null>;
  api: Toaster;
  dismiss(id: number): void;
}

export function createToasts(): Toasts {
  const errors = signal<readonly ErrorToast[]>([]);
  const notice = signal<ShownToast | null>(null);
  let next = 0;

  const dismiss = (id: number) => {
    const current = notice.peek();
    if (current?.id === id) {
      notice.set(null);
      current.onDismiss?.();
      return;
    }
    const stack = errors.peek();
    const error = stack.find((toast) => toast.id === id);
    if (!error) return;
    errors.set(stack.filter((toast) => toast !== error));
    error.onDismiss?.();
  };

  const put = (
    message: string,
    options: ToastOptions & { mark?: ShownToast["mark"] } = {},
  ): (() => void) => {
    const words = message.trim();
    if (!words) return () => {};
    const tone = options.tone ?? "default";
    const stack = errors.peek();
    if (tone === "error") {
      const existing = stack.find((toast) => toast.message === words);
      if (existing) {
        existing.repetition.update((count) => count + 1);
        return () => {};
      }
    }
    const id = ++next;
    const toast: ShownToast = {
      ...options,
      id,
      message: words,
      tone,
      visibleMs:
        tone === "error" ? null : options.visibleMs === undefined ? SHOWN_MS : options.visibleMs,
    };
    if (tone === "error") {
      const oldest = stack.length === MAX_VISIBLE ? stack[0] : undefined;
      errors.set([...stack.slice(oldest ? 1 : 0), { ...toast, repetition: signal(0) }]);
      oldest?.onDismiss?.();
    } else {
      const previous = notice.peek();
      notice.set(toast);
      previous?.onDismiss?.();
    }
    return () => dismiss(id);
  };

  return {
    errors,
    notice,
    dismiss,
    api: {
      show: (message, options) => put(message, options),
      copied(label) {
        put(label ? text("common.states.copiedLabel", { label }) : text("common.states.copied"), {
          tone: "success",
          mark: "copied",
        });
      },
      error(cause) {
        put(toErrorMessage(cause), { tone: "error" });
      },
    },
  };
}

const MARKS: Partial<Record<ToastTone, { glyph: Icon; ink: string }>> = {
  info: { glyph: Info, ink: "text-primary" },
  success: { glyph: CheckCircle2, ink: "text-success" },
  warning: { glyph: AlertTriangle, ink: "text-warning" },
  error: { glyph: CircleX, ink: "text-destructive" },
};

function Mark(props: { toast: ShownToast }): Child {
  const { toast } = props;
  if (toast.mark === "busy")
    return (
      <span class="flex text-foreground">
        <LoadingSpinner size={MARK_SIZE} />
      </span>
    );
  if (toast.mark === "copied") return <CheckCircle2 size={MARK_SIZE} class="text-foreground" />;
  const mark = MARKS[toast.tone];
  return mark ? <mark.glyph size={MARK_SIZE} class={mark.ink} /> : null;
}

/** Preserve the time left between periods when the toast is visible and unpointed. */
function lifetime(ms: number, running: Accessor<boolean>, expire: () => void) {
  let left = ms;
  effect(() => {
    if (!running()) return;
    const start = Date.now();
    const timer = setTimeout(expire, left);
    onCleanup(() => {
      clearTimeout(timer);
      left = Math.max(0, left - (Date.now() - start));
    });
  });
}

/** Holds a departing notice for its fade when there is no replacement. */
function fading(toast: Accessor<ShownToast | null>): Accessor<ShownToast | null> {
  let last = untrack(toast);
  const drawn = signal(last);
  effect(() => {
    const current = toast();
    const previous = last;
    last = current;
    drawn.set(current ?? previous);
    if (current || !previous) return;
    const timer = setTimeout(() => drawn.set(null), FADE_MS);
    onCleanup(() => clearTimeout(timer));
  });
  return drawn;
}

export function ToastStack(props: { children: Child }): Child {
  return (
    <div class="pointer-events-none absolute inset-x-4 top-3 z-50 flex flex-col items-center">
      <div class="flex w-[92%] max-w-[480px] flex-col items-center gap-2">{props.children}</div>
    </div>
  );
}

function ToastCard(props: {
  toast: ShownToast;
  repetition?: Accessor<number>;
  hidden?: Accessor<boolean>;
  leaving?: Accessor<boolean>;
  dismiss?: () => void;
}): Child {
  const { toast } = props;
  const shown = surfaceActive();
  const announced = signal(toast.message);
  const repetition = props.repetition;
  if (repetition) {
    effect(() => {
      if (repetition() === 0) return;
      // Leave a rendered frame with the live text cleared before putting it back.
      announced.set("");
      let frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => announced.set(toast.message));
      });
      onCleanup(() => cancelAnimationFrame(frame));
    });
  }
  const pointed = signal(false);
  effect(() => {
    if (!shown() || props.hidden?.()) pointed.set(false);
  });
  if (toast.visibleMs !== null && props.dismiss)
    lifetime(
      toast.visibleMs,
      () => shown() && !props.hidden?.() && !props.leaving?.() && !pointed(),
      props.dismiss,
    );
  return (
    <div
      data-testid={toast.testID ?? "app-toast"}
      data-state={() => (props.leaving?.() ? "closed" : "open")}
      class={() =>
        cn(
          "pointer-events-auto max-w-full duration-fast",
          props.hidden?.() && "hidden",
          props.leaving?.() ? "animate-out fade-out-0 fill-mode-forwards" : "animate-in fade-in-0",
        )
      }
    >
      <div
        class="flex max-w-full items-center gap-2 rounded-xl bg-popover px-3 py-2 text-ui text-foreground shadow-layer-popover"
        onPointerEnter={(event: PointerEvent) => pointed.set(event.pointerType !== "touch")}
        onPointerLeave={() => pointed.set(false)}
      >
        <div
          role={toast.tone === "error" ? "alert" : "status"}
          class="flex min-w-0 items-center gap-2"
        >
          <Show when={() => toast.mark || MARKS[toast.tone]}>
            <span class="grid shrink-0 place-items-center">
              <Mark toast={toast} />
            </span>
          </Show>
          <span
            data-testid="app-toast-message"
            aria-hidden={repetition ? true : undefined}
            class="min-w-0 shrink [overflow-wrap:anywhere]"
          >
            {toast.message}
          </span>
          {repetition && <span class="sr-only">{announced}</span>}
        </div>
        {toast.tone === "error" && props.dismiss ? (
          <IconButton
            label={text("common.actions.close")}
            keepSizeOnTouch
            class="shrink-0"
            onPress={props.dismiss}
          >
            <X size={ICON_BUTTON_GLYPH_SIZE} />
          </IconButton>
        ) : null}
      </div>
    </div>
  );
}

export function ToastNotice(props: {
  notice: Accessor<ShownToast | null>;
  hidden?: Accessor<boolean>;
  dismiss?(id: number): void;
}): Child {
  const drawn = fading(props.notice);
  return () => {
    const toast = drawn();
    if (!toast) return null;
    return (
      <ToastCard
        toast={toast}
        hidden={props.hidden}
        leaving={() => props.notice() === null}
        dismiss={props.dismiss && (() => props.dismiss?.(toast.id))}
      />
    );
  };
}

export function ToastViewport(props: { toasts: Toasts }): Child {
  const { toasts } = props;
  const full = computed(() => toasts.errors().length === MAX_VISIBLE);
  return (
    <ToastStack>
      <For each={toasts.errors} keyBy={(toast) => toast.id}>
        {(toast) => {
          const error = untrack(toast);
          return (
            <ToastCard
              toast={error}
              repetition={error.repetition}
              dismiss={() => toasts.dismiss(error.id)}
            />
          );
        }}
      </For>
      <ToastNotice notice={toasts.notice} hidden={full} dismiss={toasts.dismiss} />
    </ToastStack>
  );
}
