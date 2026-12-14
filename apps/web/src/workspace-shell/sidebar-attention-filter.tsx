import { type Child, type MaybeAccessor, read, signal } from "@stoa/view";
import { text } from "@/i18n/text";
import { Button } from "@/ui/button";
import { SIDEBAR_FILTER_KEY } from "../browser-storage";
import { cn } from "../lib/utils";

export type SidebarFilter = "all" | "progress";

function storedFilter(): SidebarFilter {
  try {
    return window.localStorage.getItem(SIDEBAR_FILTER_KEY) === "progress" ? "progress" : "all";
  } catch {
    return "all";
  }
}

const activeFilter = signal<SidebarFilter>(storedFilter());

function toggleFilter() {
  const next: SidebarFilter = activeFilter.peek() === "progress" ? "all" : "progress";
  try {
    window.localStorage.setItem(SIDEBAR_FILTER_KEY, next);
  } catch {
    // Storage can be unavailable in hardened or embedded browsing contexts.
  }
  activeFilter.set(next);
}

export interface SidebarAttention {
  /** The Panes that need the user now, in the order Next attention walks them. */
  unreadQueue: MaybeAccessor<readonly string[]>;
  progressPanes: MaybeAccessor<ReadonlySet<string>>;
  hasNext: MaybeAccessor<boolean>;
  onNext: () => void;
}

export function sidebarFilteredPanes(attention: Pick<SidebarAttention, "progressPanes">) {
  return activeFilter() === "progress" ? read(attention.progressPanes) : null;
}

/** The shared heading for the Workspace list in the rail and the drawer. */
export function SidebarAttentionFilter(
  props: Pick<SidebarAttention, "progressPanes"> & { drawer?: boolean },
): Child {
  const progressCount = () => read(props.progressPanes).size;
  return (
    <fieldset
      class="sidebar-attention-filter min-w-0"
      aria-label={text("shell.sidebar.workspaces")}
    >
      {/* The row runs from the right: the control comes first and the label takes the space left
          of it. When the label's whole text does not fit beside it, in whatever language, it
          wraps onto a second line far below the row, which the row clips; the control then fills
          the row alone. The clip margin keeps its focus halo and touch reach. */}
      <div
        class={cn(
          "flex min-w-0 flex-row-reverse flex-wrap content-start gap-x-1 gap-y-12 overflow-y-clip [overflow-clip-margin:var(--spacing-2)]",
          props.drawer ? "h-12 pr-0 pl-2" : "h-8 pr-1 pl-1 pointer-coarse:pr-0",
        )}
      >
        <div data-slot="attention-controls" class="flex h-full min-w-0 grow items-center gap-1">
          <Button
            variant="ghost"
            touch="reach"
            class={cn(
              "flex-none gap-1 rounded-full font-semibold text-muted-foreground aria-pressed:bg-[color-mix(in_oklch,var(--primary)_12%,transparent)] aria-pressed:text-link",
              props.drawer ? "h-9 min-h-9 px-2 text-control" : "h-6 min-h-6 px-1 text-meta",
            )}
            aria-pressed={() => String(activeFilter() === "progress")}
            aria-label={() => text("shell.attention.progressCount", { count: progressCount() })}
            onClick={toggleFilter}
          >
            {text("shell.attention.progress")}
            <span class="tabular-nums">{progressCount}</span>
          </Button>
        </div>
        {/* It takes nearly all the room the control leaves, so it keeps its own width. */}
        <span
          data-slot="attention-heading-label"
          class={cn(
            "flex h-full shrink-0 grow-[1000] items-center whitespace-nowrap text-meta font-semibold text-muted-foreground",
            !props.drawer && "pl-1",
          )}
          aria-hidden="true"
        >
          {text("shell.sidebar.workspaces")}
        </span>
      </div>
    </fieldset>
  );
}
