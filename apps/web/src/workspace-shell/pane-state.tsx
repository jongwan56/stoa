import { type Child, type MaybeAccessor, read } from "@stoa/view";
import type { JSX } from "@stoa/view/jsx-runtime";
import { renderErrorSummary } from "@/components/render-error-boundary";
import { text } from "@/i18n/text";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";
import type { Icon } from "@/ui/icon";
import { CircleAlert } from "@/ui/icons";

export type PaneStateTone = "quiet" | "progress" | "warning";

/** A message that fills a Pane's content area, in the colors of the Pane's kind. Other attributes
 * go on its root. */
export function PaneStateView(
  props: {
    /** An Agent, Git or work Pane; the others are Terminal Panes. */
    agent: boolean;
    tone: PaneStateTone;
    icon: Icon;
    spin?: boolean;
    title: MaybeAccessor<string>;
    description: MaybeAccessor<string>;
    class?: string;
    children?: Child;
  } & Omit<JSX.IntrinsicElements["div"], "class" | "children" | "title">,
): Child {
  const {
    agent,
    tone,
    icon: Icon,
    spin = false,
    title,
    description,
    class: className,
    children,
    ...rest
  } = props;
  return (
    <div
      class={cn(
        "terminal-state absolute inset-0 z-10 grid overflow-y-auto p-6 text-center font-sans",
        agent
          ? "bg-surface text-foreground"
          : "bg-[var(--terminal)] text-[var(--terminal-foreground)]",
        className,
      )}
      {...rest}
    >
      <div class="m-auto grid max-w-empty justify-items-center">
        <span
          class={cn(
            "grid size-12 place-items-center rounded-2xl",
            agent && tone === "quiet" && "bg-field text-muted-foreground",
            agent && tone === "progress" && "bg-[var(--brand-surface)] text-primary",
            agent && tone === "warning" && "bg-warning-surface text-warning",
            !agent &&
              tone !== "warning" &&
              "bg-[color-mix(in_oklch,var(--terminal-foreground)_9%,transparent)] text-[var(--terminal-muted)]",
            !agent &&
              tone === "warning" &&
              "bg-[color-mix(in_oklch,var(--terminal-warning)_12%,transparent)] text-[var(--terminal-warning)]",
          )}
          aria-hidden="true"
        >
          <Icon class={cn("size-6", spin && "animate-spin motion-reduce:animate-none")} />
        </span>
        <h2 class="mt-4 text-title font-semibold tracking-[-0.01em]">{() => read(title)}</h2>
        <p
          class={cn(
            "mt-2 max-w-empty text-description text-pretty",
            agent ? "text-muted-foreground" : "text-[var(--terminal-muted)]",
          )}
        >
          {() => read(description)}
        </p>
        {children}
      </div>
    </div>
  );
}

/**
 * In place of a Pane surface that failed to render. The Pane header still closes or splits the
 * Pane, and the rest of the Tab keeps working.
 */
export function PaneRenderError(props: {
  agent: boolean;
  error: Error;
  onRetry: () => void;
}): Child {
  return (
    <PaneStateView
      agent={props.agent}
      tone="warning"
      icon={CircleAlert}
      title={text("panes.error.title")}
      description={text("panes.error.description")}
      role="alert"
      data-pane-render-error=""
    >
      <p
        class={cn(
          "mt-3 max-w-empty font-mono text-caption break-words",
          props.agent ? "text-muted-foreground" : "text-[var(--terminal-muted)]",
        )}
      >
        {renderErrorSummary(props.error)}
      </p>
      <Button class="mt-4" variant="secondary" onClick={() => props.onRetry()}>
        {text("general.action.retry")}
      </Button>
    </PaneStateView>
  );
}
