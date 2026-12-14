import type { EditStatus } from "@stoa/agent-core/file-editor";
import { fileSizeLabel } from "@stoa/agent-core/file-formats";
import { text } from "@stoa/agent-core/i18n/text";
import { ICON_SIZE } from "@stoa/agent-core/ui-tokens";
import { type Accessor, type Child, Show } from "@stoa/view";
import { AlertTriangle } from "@/ui/icons";
import { Button } from "../controls/button";
import { PaneContentToolbar } from "../controls/pane-toolbar";
import { SegmentedControl } from "../controls/segmented-control";
import { LoadingSpinner } from "../display/loading-spinner";

export type TextFileView = "preview" | "source";
type Cursor = { line: number; column: number };

/** What the band under the toolbar says of the disk: changed (with the ways out) or removed. */
export type FileConflict =
  | { kind: "changed"; canOverwrite: boolean; onReload(): void; onOverwrite(): void }
  | { kind: "deleted" };

const MUTED = "text-meta text-muted-foreground";

/** A fact the toolbar shows in short, read out in full to assistive technology. */
function Fact(props: { shown: Child; said: Child; class?: string }): Child {
  return (
    <span class={props.class ?? MUTED}>
      <span aria-hidden="true">{props.shown}</span>
      <span class="sr-only">{props.said}</span>
    </span>
  );
}

/** How saving stands: a dot for unsaved edits, a spinner while saving, or that it failed. */
function SaveStatus(props: { status: EditStatus | undefined }): Child {
  switch (props.status) {
    case "dirty":
      return (
        <span
          role="img"
          aria-label={text("panels.file.editor.unsavedChanges")}
          class="size-1.5 rounded-full bg-muted-foreground"
        />
      );
    case "saving":
      return [
        <LoadingSpinner size={14} color="var(--muted-foreground)" />,
        <span class={MUTED}>{text("panels.file.editor.saving")}</span>,
      ];
    case "error":
      return (
        <span class="text-meta text-destructive">{text("panels.file.editor.saveFailed")}</span>
      );
    default:
      return null;
  }
}

/**
 * The bar over a text file: its size and line count; how saving stands, the Vim mode and where
 * the cursor is, while the file is edited; and the choice of Preview or Source for a file that has
 * a preview. A conflict with the disk shows in a band beneath it.
 */
export function TextFileToolbar(props: {
  size: Accessor<number>;
  lineCount: Accessor<number>;
  /** The view shown and how to choose another, for a file with a preview. */
  view?: {
    shown: Accessor<TextFileView>;
    choose(view: TextFileView): void;
    previewLabel?: string;
  };
  editorStatus?: Accessor<EditStatus | undefined>;
  onSave?: () => void;
  cursor?: Accessor<Cursor | undefined>;
  vimMode?: Accessor<string | null>;
  conflict?: Accessor<FileConflict | null>;
}): Child {
  const size = () => fileSizeLabel(props.size());
  const status = () => props.editorStatus?.();
  const canSave = () => {
    const now = status();
    return now === "dirty" || now === "error";
  };
  const view = props.view;
  const onSave = props.onSave;
  return (
    <div class="shrink-0">
      <PaneContentToolbar testID="file-panel-bar">
        <div class="flex h-full w-full items-center gap-3 px-3">
          <div class="flex min-w-0 flex-1 items-center gap-2">
            <Fact
              class={`truncate ${MUTED}`}
              shown={size}
              said={() => text("panels.file.editor.fileSize", { size: size() })}
            />
            <span class={`truncate ${MUTED}`}>
              {() => text("panels.file.editor.lines", { count: props.lineCount() })}
            </span>
          </div>
          {/* biome-ignore lint/a11y/useSemanticElements: the group gathers read-only facts about the editor. */}
          <div
            role="group"
            aria-label={() => {
              const now = status();
              return now ? text("panels.file.editor.editorStatus", { status: now }) : undefined;
            }}
            class="flex shrink-0 items-center gap-2"
          >
            {() => <SaveStatus status={status()} />}
            <Show when={() => props.vimMode?.()}>
              {(mode) => (
                <Fact
                  class={`font-mono ${MUTED}`}
                  shown={mode}
                  said={() => text("panels.file.editor.vimMode", { mode: mode() })}
                />
              )}
            </Show>
            <Show when={() => props.cursor?.()}>
              {(cursor) => (
                <Fact
                  shown={() => text("panels.file.editor.cursorPosition", cursor())}
                  said={() => text("panels.file.editor.cursor", cursor())}
                />
              )}
            </Show>
          </div>
          {onSave ? (
            <Button
              size="sm"
              variant={() => (canSave() ? "default" : "outline")}
              disabled={() => !canSave()}
              testID="file-save-button"
              onPress={onSave}
            >
              {text("panels.file.editor.save")}
            </Button>
          ) : null}
          {view ? (
            <SegmentedControl
              size="sm"
              value={view.shown}
              onChange={view.choose}
              testID="file-preview-mode"
              segments={(["preview", "source"] as const).map((value) => ({
                value,
                label:
                  value === "preview" && view.previewLabel
                    ? view.previewLabel
                    : text(`panels.file.editor.${value}`),
                testID: `file-mode-${value}`,
              }))}
            />
          ) : null}
        </div>
      </PaneContentToolbar>
      <Show when={() => props.conflict?.()}>
        <ConflictBand conflict={() => props.conflict?.() ?? null} />
      </Show>
    </div>
  );
}

/**
 * The band saying the file changed on disk under unsaved edits (overwrite, where there are edits
 * to keep, or reload) or was removed (the open text stays).
 */
export function ConflictBand(props: { conflict: Accessor<FileConflict | null> }): Child {
  // Read as the band goes too, when the conflict is already resolved.
  const changed = () => {
    const conflict = props.conflict();
    return conflict?.kind === "changed" ? conflict : null;
  };
  const detail = () => {
    const conflict = props.conflict();
    if (conflict?.kind === "deleted") return text("panels.file.editor.preservedDescription");
    return conflict?.canOverwrite ? text("panels.file.editor.conflictDescription") : null;
  };
  return (
    <div
      data-testid="file-conflict-alert"
      role="alert"
      class="flex min-h-12 flex-wrap items-center gap-3 bg-warning-surface px-3 py-2"
    >
      <AlertTriangle size={ICON_SIZE.sm} class="shrink-0 text-warning" />
      <div class="grid min-w-0 grow basis-[180px] gap-1">
        <p class="text-ui font-medium text-warning">
          {() =>
            text(changed() ? "panels.file.editor.changedOnDisk" : "panels.file.editor.deletedTitle")
          }
        </p>
        <Show when={detail}>{(said) => <p class={MUTED}>{said}</p>}</Show>
      </div>
      <Show when={changed}>
        {(conflict) => (
          <div class="ml-auto flex shrink-0 gap-2">
            <Show when={() => conflict()?.canOverwrite}>
              <Button variant="outline" onPress={() => conflict()?.onOverwrite()}>
                {text("panels.file.editor.overwrite")}
              </Button>
            </Show>
            <Button variant="outline" onPress={() => conflict()?.onReload()}>
              {text("panels.file.editor.reload")}
            </Button>
          </div>
        )}
      </Show>
    </div>
  );
}
