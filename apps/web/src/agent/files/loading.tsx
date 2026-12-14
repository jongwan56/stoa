import { text } from "@stoa/agent-core/i18n/text";
import type { Child } from "@stoa/view";
import { LoadingSpinner } from "../display/loading-spinner";

/** A file Pane still reading: a spinner and its words over the whole panel, on the surface. */
export function FilePanelLoading(): Child {
  return (
    <div
      class="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-surface p-4"
      data-testid="file-preview-loading"
    >
      <LoadingSpinner size="small" color="var(--muted-foreground)" />
      <span class="mt-2 text-ui text-muted-foreground">{text("panels.file.loading")}</span>
    </div>
  );
}
