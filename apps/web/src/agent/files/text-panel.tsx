import { followFile, type PaneFile, type PaneFileLocation } from "@stoa/agent-core/file-access";
import { conflictNotice, type EditStatus, FileEditor } from "@stoa/agent-core/file-editor";
import { fileSizeLabel } from "@stoa/agent-core/file-formats";
import { text } from "@stoa/agent-core/i18n/text";
import { isComposingKey, isSaveKey } from "@stoa/agent-core/input-keyboard";
import { overlayOpen } from "@stoa/agent-core/overlays";
import { appSettings } from "@stoa/agent-core/pane-settings";
import { onMac } from "@stoa/agent-core/shortcut-labels";
import {
  type ReadonlySourcePresentation,
  selectFileTextMode,
} from "@stoa/agent-core/source-budget";
import { confirmDialog } from "@stoa/agent-core/utils/confirm-dialog";
import {
  type Accessor,
  type Child,
  computed,
  effect,
  onCleanup,
  signal,
  untrack,
} from "@stoa/view";
import { Button } from "../controls/button";
import type { UnsavedFileWrites } from "../panels/pending-file-writes";
import { FilePanelLoading } from "./loading";
import { FileEditorView, FileSourceView } from "./source-views";
import { type FileConflict, TextFileToolbar, type TextFileView } from "./text-toolbar";

export interface TextPreviewContext {
  content: Accessor<string>;
  /** Present for editable files; writes updates into the shared FileEditor state. */
  onEdit?: (nextContent: string) => void;
  /** Registers a flush callback run before saving so active inline edits are included. */
  onRegisterFlush?: (flush: () => void) => () => void;
  /** Switches the panel to the Source view. */
  openSource(): void;
}

export interface TextFilePanelProps {
  file: PaneFile;
  location: Accessor<PaneFileLocation>;
  trackEdits(editor: Pick<UnsavedFileWrites, "save">): () => void;
  /** Closes this file Pane (e.g. from Vim `:q`, `:q!`, `:wq`, `:x`). */
  closePane?(options?: { discard?: boolean }): Promise<void> | void;
  /** The file's alternate view of its text, for a file that has one (Markdown, CSV/TSV). */
  preview?: (context: TextPreviewContext) => Child;
  /** Label for the alternate view segment (defaults to "Preview"). */
  previewLabel?: string;
  /** Whether the Pane's shortcuts (find, save) apply to this file. */
  findListening: Accessor<boolean>;
}

/** A message in the panel's middle: a failure, or (with the file's size) that it is too large. */
function TextMessage(props: { message: Child; size?: () => number; retry?(): void }): Child {
  const tooLarge = props.size !== undefined;
  return (
    <div
      class="flex flex-1 flex-col items-center justify-center gap-3 p-4"
      data-testid={tooLarge ? "file-source-too-large" : undefined}
    >
      <span
        class={
          tooLarge
            ? "text-center text-ui text-muted-foreground"
            : "text-center text-ui text-destructive"
        }
      >
        {props.message}
      </span>
      {tooLarge ? (
        <span class="text-center text-ui text-muted-foreground">
          {() => fileSizeLabel(props.size?.() ?? 0)}
        </span>
      ) : null}
      {props.retry ? (
        <Button variant="outline" onPress={props.retry}>
          {text("common.actions.retry")}
        </Button>
      ) : null}
    </div>
  );
}

/** How many lines `content` has: one more than its line feeds. */
function lineCount(content: string): number {
  let lines = 1;
  for (let at = content.indexOf("\n"); at !== -1; at = content.indexOf("\n", at + 1)) lines++;
  return lines;
}

/**
 * Preview or Source. A file with a preview opens on it, unless the Pane was opened at a line;
 * each later location with a line shows the source again.
 */
function viewChoice(location: Accessor<PaneFileLocation>) {
  const shown = signal<TextFileView>(untrack(location).lineStart ? "source" : "preview");
  let first = true;
  effect(() => {
    const { lineStart } = location();
    if (!first && lineStart) shown.set("source");
    first = false;
  });
  return shown;
}

type EditorFacts = {
  editorStatus: Accessor<EditStatus>;
  onSave(): void;
  cursor: Accessor<{ line: number; column: number }>;
  vimMode: Accessor<string | null>;
  conflict: Accessor<FileConflict | null>;
};

/**
 * A text file's toolbar over its preview or its source. The source is drawn anew each time it is
 * shown; while the preview shows, the toolbar leaves out the cursor and the Vim mode.
 */
function TextPane(props: {
  panel: TextFilePanelProps;
  content: Accessor<string>;
  onEdit?: (nextContent: string) => void;
  onRegisterFlush?: (flush: () => void) => () => void;
  source: () => Child;
  editor?: EditorFacts;
}): Child {
  const { panel, editor } = props;
  const preview = panel.preview;
  const shown = viewChoice(panel.location);
  const previewing = computed(() => Boolean(preview) && shown() === "preview");
  const lines = computed(() => lineCount(props.content()));
  return (
    <div class="flex min-h-0 flex-1 flex-col">
      <TextFileToolbar
        size={() => panel.file.size}
        lineCount={lines}
        view={
          preview
            ? {
                shown,
                choose: (view) => shown.set(view),
                previewLabel: panel.previewLabel,
              }
            : undefined
        }
        editorStatus={editor?.editorStatus}
        onSave={editor?.onSave}
        cursor={() => (previewing() ? undefined : editor?.cursor())}
        vimMode={() => (previewing() ? null : (editor?.vimMode() ?? null))}
        conflict={editor?.conflict}
      />
      {() =>
        previewing() && preview
          ? untrack(() =>
              preview({
                content: props.content,
                onEdit: props.onEdit,
                onRegisterFlush: props.onRegisterFlush,
                openSource: () => shown.set("source"),
              }),
            )
          : untrack(props.source)
      }
    </div>
  );
}

/** A file too large to edit: read-only, its text read again when it changes on disk. */
function ReadOnlyTextFile(props: {
  panel: TextFilePanelProps;
  presentation: ReadonlySourcePresentation;
}): Child {
  const { panel } = props;
  const reading = followFile(panel.file, (file) => file.text());
  const phase = computed(() => reading().status);
  const content = computed(() => {
    const now = reading();
    return now.status === "ready" ? now.value : "";
  });
  return () => {
    switch (phase()) {
      case "loading":
        return <FilePanelLoading />;
      case "failed":
        return untrack(() => {
          const now = reading();
          const message = now.status === "failed" ? now.error.message : "";
          return <TextMessage message={message || text("panels.file.failedToLoad")} />;
        });
      default:
        return untrack(() => (
          <TextPane
            panel={panel}
            content={content}
            source={() => (
              <FileSourceView
                content={content}
                filename={untrack(panel.location).path}
                location={panel.location}
                presentation={props.presentation}
                findListening={panel.findListening}
              />
            )}
          />
        ));
    }
  };
}

/**
 * A file small enough to edit. Edits stay unsaved until the user saves explicitly (Mod+S, the
 * Save button, or Vim `:w` / `:wq` / `:x`). A conflict with the disk shows under the toolbar;
 * reloading over edits asks first.
 */
function EditableTextFile(props: {
  panel: TextFilePanelProps;
  keepEditor(keep: boolean): void;
}): Child {
  const { panel } = props;
  const settings = appSettings();
  const vimOn = computed(() => settings.settings().vimKeybindings);
  const model = new FileEditor({ file: panel.file });
  model.open();
  onCleanup(() => model.dispose());
  const state = model.state;
  const cursor = signal({ line: 1, column: 1 });
  const vimMode = signal<string | null>(untrack(vimOn) ? "NORMAL" : null);
  const modified = computed(() => state().modified);
  let flushPreview: (() => void) | undefined;
  const registerFlush = (flush: () => void) => {
    flushPreview = flush;
    return () => {
      if (flushPreview === flush) flushPreview = undefined;
    };
  };
  const saveNow = () => {
    flushPreview?.();
    return model.save();
  };
  const finishSaveNow = () => {
    flushPreview?.();
    return model.finishSaving();
  };
  effect(() => {
    props.keepEditor(modified());
    if (modified())
      onCleanup(
        panel.trackEdits({
          save: finishSaveNow,
        }),
      );
  });
  // Handle Mod+S across the whole file Pane (including Markdown/table views and non-Latin layouts).
  const saveShortcut = (event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      isComposingKey(event) ||
      overlayOpen() ||
      document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]')
    )
      return;
    if (!isSaveKey(event, onMac())) return;
    event.preventDefault();
    void saveNow();
  };
  effect(() => {
    if (!panel.findListening()) return;
    document.addEventListener("keydown", saveShortcut);
    onCleanup(() => document.removeEventListener("keydown", saveShortcut));
  });

  const reload = async () => {
    if (untrack(state).modified) {
      const sure = await confirmDialog({
        title: text("panels.file.editor.reloadTitle"),
        message: text("panels.file.editor.reloadMessage"),
        confirmLabel: text("panels.file.editor.reload"),
        destructive: true,
      });
      if (!sure) return;
      if (selectFileTextMode(panel.file.size) !== "editable") {
        model.dispose();
        props.keepEditor(false);
        return;
      }
    }
    await model.reload();
  };
  const conflict = computed(
    (): FileConflict | null => {
      const notice = conflictNotice(state());
      if (!notice || notice.kind === "deleted") return notice;
      return {
        kind: "changed",
        canOverwrite: notice.canOverwrite && selectFileTextMode(panel.file.size) === "editable",
        onReload: () => void reload(),
        onOverwrite: () => void model.overwrite(),
      };
    },
    {
      equals: (before, after) =>
        before?.kind === after?.kind &&
        (before?.kind !== "changed" ||
          before.canOverwrite === (after as { canOverwrite: boolean }).canOverwrite),
    },
  );
  const phase = computed(() => {
    const { status } = state();
    return status === "loading" || status === "failed" ? status : "open";
  });
  const content = computed(() => state().content);

  return () => {
    switch (phase()) {
      case "loading":
        return <FilePanelLoading />;
      case "failed":
        return (
          <TextMessage
            message={() => state().error ?? text("panels.file.failedToLoad")}
            retry={() => void model.reload()}
          />
        );
      default:
        return untrack(() => (
          <TextPane
            panel={panel}
            content={content}
            onEdit={(next) => model.edit(next)}
            onRegisterFlush={registerFlush}
            editor={{
              editorStatus: () => state().status,
              onSave: () => void saveNow(),
              cursor,
              vimMode,
              conflict,
            }}
            source={() => (
              <div class="relative flex min-h-0 flex-1 flex-col">
                <FileEditorView
                  model={model}
                  filename={untrack(panel.location).path}
                  location={panel.location}
                  vim={vimOn}
                  closePane={panel.closePane}
                  onCursor={(position) => cursor.set(position)}
                  onVimMode={(mode) => vimMode.set(mode)}
                  findListening={panel.findListening}
                />
              </div>
            )}
          />
        ));
    }
  };
}

/**
 * A text file: editable up to 1 MiB, read-only above that (highlighted up to 10 MiB), and above
 * the display limit only its size. The choice follows the file's size as the Host reports it.
 */
export function TextFilePanel(props: TextFilePanelProps): Child {
  const editing = signal(false);
  const mode = computed(() => (editing() ? "editable" : selectFileTextMode(props.file.size)));
  return () => {
    const chosen = mode();
    return untrack(() => {
      if (chosen === "editable")
        return <EditableTextFile panel={props} keepEditor={(keep) => editing.set(keep)} />;
      if (chosen === "unsupported")
        return (
          <TextMessage
            message={text("panels.file.tooLargeToDisplay")}
            size={() => props.file.size}
          />
        );
      return <ReadOnlyTextFile panel={props} presentation={chosen} />;
    });
  };
}
