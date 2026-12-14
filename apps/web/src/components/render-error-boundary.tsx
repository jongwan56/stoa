import {
  batch,
  type Child,
  catchError,
  effect,
  type MaybeAccessor,
  read,
  render,
  scope,
  signal,
  untrack,
} from "@stoa/view";
import { text } from "@/i18n/text";
import { Button } from "@/ui/button";
import { CircleAlert } from "@/ui/icons";
import { reloadPage } from "../browser-storage";
import { NAVIGATION_STORAGE_KEY } from "../navigation-persistence";
import { errorFingerprint, recordTelemetry } from "../telemetry";

/** The first line of a render error, for the person reporting it; never sent anywhere. */
export function renderErrorSummary(error: Error) {
  const line = (error.message || error.name).split("\n", 1)[0] ?? "";
  return line.length > 240 ? `${line.slice(0, 239)}…` : line;
}

export interface RenderErrorBoundaryProps {
  /** Where the boundary sits, for `client.error`: the whole app or one Pane. */
  scope: "app" | "pane";
  /** The surface below it, for `client.error`. */
  surface?: MaybeAccessor<string | undefined>;
  /** A different value starts over, for content that replaced what failed. */
  resetKey?: MaybeAccessor<string | undefined>;
  fallback: (error: Error, retry: () => void) => Child;
  /** Drawn again from scratch on a retry. */
  children: Child;
}

/**
 * Keeps an error inside the surface that raised it, thrown while it renders or later by its
 * effects, instead of taking down the whole app, and records it as `client.error` without its
 * message.
 */
export function RenderErrorBoundary(props: RenderErrorBoundaryProps): Child {
  const failure = signal<Error | null>(null);
  /** Counts fresh draws of the children, after a retry or a reset. */
  const attempt = signal(0);
  /** Whether what shows is the fallback, by a failure while drawing or a later one. */
  let failed = false;
  const retry = () =>
    batch(() => {
      failure.set(null);
      attempt.update((value) => value + 1);
    });
  let first = true;
  effect(() => {
    read(props.resetKey);
    if (first) {
      first = false;
      return;
    }
    if (failed) untrack(retry);
  });
  const record = (reason: unknown) => {
    const error = reason instanceof Error ? reason : new Error(String(reason));
    const surface = untrack(() => read(props.surface));
    recordTelemetry("client.error", {
      tags: {
        type: "render",
        scope: props.scope,
        ...(surface ? { surface } : {}),
        ...errorFingerprint(reason),
      },
    });
    return error;
  };
  return () => {
    const error = failure();
    attempt();
    failed = error !== null;
    if (error) return untrack(() => props.fallback(error, retry));
    return untrack(() => {
      let rendering = true;
      let thrown: Error | null = null;
      let content: Child = null;
      scope((dispose) => {
        content = catchError(
          () => render(props.children),
          (reason) => {
            const error = record(reason);
            if (rendering) thrown = error;
            else failure.set(error);
          },
        ) as Child;
        if (thrown) dispose();
      });
      rendering = false;
      failed = thrown !== null;
      return thrown ? props.fallback(thrown, retry) : content;
    });
  };
}

/**
 * In place of the whole app when it failed outside every Pane. Reopening without the last Tab
 * escapes a failure that the restored navigation would repeat.
 */
export function AppRenderError(props: { error: Error }): Child {
  return (
    <main
      class="fixed inset-0 grid overflow-y-auto bg-background p-6 text-center font-sans text-foreground"
      role="alert"
      data-app-render-error=""
    >
      <div class="m-auto grid max-w-empty justify-items-center">
        <span
          class="grid size-12 place-items-center rounded-2xl bg-warning-surface text-warning"
          aria-hidden="true"
        >
          <CircleAlert class="size-6" />
        </span>
        <h1 class="mt-4 text-title font-medium tracking-[-0.01em]">
          {text("shell.renderError.title")}
        </h1>
        <p class="mt-2 text-description text-pretty text-muted-foreground">
          {text("shell.renderError.description")}
        </p>
        <p class="mt-3 font-mono text-caption break-words text-muted-foreground">
          {renderErrorSummary(props.error)}
        </p>
        <div class="mt-4 flex flex-wrap justify-center gap-2">
          <Button onClick={() => reloadPage()}>{text("shell.renderError.reload")}</Button>
          <Button
            variant="secondary"
            onClick={() => {
              try {
                window.localStorage.removeItem(NAVIGATION_STORAGE_KEY);
              } catch {
                // Storage can be unavailable; reloading still retries.
              }
              reloadPage();
            }}
          >
            {text("shell.renderError.openDefault")}
          </Button>
        </div>
      </div>
    </main>
  );
}
