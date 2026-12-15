import { type Child, type MaybeAccessor, read, Show, signal } from "@stoa/view";
import { text } from "@/i18n/text";
import { Button } from "@/ui/button";
import { IconButton } from "@/ui/icon-button";
import { ArrowRight } from "@/ui/icons";
import { shortcutLabel, shortcutNames } from "../app-shortcuts";
import { SIDEBAR_FILTER_KEY } from "../browser-storage";
import { cn } from "../lib/utils";

export type SidebarView = "all" | "progress";

function storedView(): SidebarView {
  try {
    return window.localStorage.getItem(SIDEBAR_FILTER_KEY) === "progress" ? "progress" : "all";
  } catch {
    return "all";
  }
}

const activeView = signal<SidebarView>(storedView());

function selectView(next: SidebarView) {
  try {
    window.localStorage.setItem(SIDEBAR_FILTER_KEY, next);
  } catch {
    // Storage can be unavailable in hardened or embedded browsing contexts.
  }
  activeView.set(next);
}

export interface SidebarAttention {
  /** The Panes that need the user now, in the order Next attention walks them. */
  unreadQueue: MaybeAccessor<readonly string[]>;
  progressPanes: MaybeAccessor<readonly string[]>;
  hasNext: MaybeAccessor<boolean>;
  onNext: () => void;
}

export const showingProgress = () => activeView() === "progress";

export function SidebarViews(props: SidebarAttention & { drawer?: boolean }): Child {
  const count = () => read(props.progressPanes).length;
  const unread = () => read(props.unreadQueue).length;
  // A segmented choice: the chosen view is the raised sheet on a field track, as the active Tab is
  // on the window.
  const button = cn(
    // The views may shrink so a long count truncates its label instead of running under Next
    // attention.
    "min-w-0 shrink grow gap-1 px-1 font-medium text-muted-foreground aria-pressed:bg-surface aria-pressed:text-foreground aria-pressed:shadow-layer-tab aria-pressed:focus-visible:shadow-focus-ring",
    props.drawer ? "h-9 min-h-9 text-control" : "h-7 min-h-7 text-meta touch:h-9 touch:min-h-9",
  );
  return (
    <fieldset
      class={cn(
        "sidebar-views flex min-w-0 items-center gap-1",
        props.drawer ? "h-12" : "h-9 touch:h-12",
      )}
      aria-label={text("shell.sidebar.workspaces")}
    >
      <div
        class={cn(
          "flex min-w-0 grow items-center bg-field",
          props.drawer
            ? "h-11 rounded-full p-1"
            : "h-9 rounded-xl p-1 touch:h-11 touch:rounded-full",
        )}
      >
        <Button
          variant="ghost"
          touch="reach"
          class={button}
          aria-pressed={() => String(!showingProgress())}
          onClick={() => selectView("all")}
        >
          <span class="min-w-0 truncate">{text("shell.sidebar.workspaces")}</span>
        </Button>
        <Button
          variant="ghost"
          touch="reach"
          class={button}
          aria-pressed={() => String(showingProgress())}
          aria-label={() => text("shell.attention.progressCount", { count: count() })}
          aria-description={() =>
            unread() ? text("shell.attention.unreadCount", { count: unread() }) : undefined
          }
          onClick={() => selectView("progress")}
        >
          <span class="min-w-0 truncate">{text("shell.attention.progress")}</span>
          <span class="flex-none text-caption tabular-nums text-muted-foreground">{count}</span>
          <Show when={() => !showingProgress() && unread() > 0}>
            <span
              class="size-1.5 flex-none rounded-full bg-primary"
              aria-hidden="true"
              data-slot="attention-dot"
            />
          </Show>
        </Button>
      </div>
      <Show when={props.hasNext}>
        <IconButton
          label={shortcutNames.nextAttention}
          shortcut={shortcutLabel("nextAttention")}
          // Drawn 28px on touch so the views keep the width their labels need; its reach spans the
          // gap and the track's inset, and the resize handle keeps the rail's gutter.
          touch="reach"
          class="size-6 flex-none text-muted-foreground touch:size-7"
          onClick={props.onNext}
        >
          <ArrowRight />
        </IconButton>
      </Show>
    </fieldset>
  );
}
