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
  const button = cn(
    "min-w-0 grow gap-1 rounded-lg px-1 font-semibold text-muted-foreground aria-pressed:bg-[color-mix(in_oklch,var(--primary)_12%,transparent)] aria-pressed:text-link",
    props.drawer ? "h-10 min-h-10 text-control" : "h-7 min-h-7 text-meta",
  );
  return (
    <fieldset
      class={cn("sidebar-views flex min-w-0 items-center gap-1", props.drawer ? "h-12" : "h-8")}
      aria-label={text("shell.sidebar.workspaces")}
    >
      <Button
        variant="ghost"
        touch="reach"
        class={button}
        aria-pressed={() => String(!showingProgress())}
        onClick={() => selectView("all")}
      >
        <span class="truncate">{text("shell.sidebar.workspaces")}</span>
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
        <span class="truncate">{text("shell.attention.progress")}</span>
        <span class="tabular-nums">{count}</span>
        <Show when={() => !showingProgress() && unread() > 0}>
          <span
            class="size-1.5 flex-none rounded-full bg-primary"
            aria-hidden="true"
            data-slot="attention-dot"
          />
        </Show>
      </Button>
      <Show when={props.hasNext}>
        <IconButton
          label={shortcutNames.nextAttention}
          shortcut={shortcutLabel("nextAttention")}
          touch="reach"
          class="size-6 flex-none text-muted-foreground pointer-coarse:w-11"
          onClick={props.onNext}
        >
          <ArrowRight />
        </IconButton>
      </Show>
    </fieldset>
  );
}
