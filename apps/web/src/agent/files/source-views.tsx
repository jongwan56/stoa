import {
  Annotation,
  Compartment,
  EditorState,
  type Extension,
  Transaction,
} from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { type CodeMirrorV, type ExParams, getCM, Vim, vim } from "@replit/codemirror-vim";
import { editingExtensions, editorLook } from "@stoa/agent-core/editor-decorations";
import { editorGrammar } from "@stoa/agent-core/editor-syntax";
import type { FileEditor } from "@stoa/agent-core/file-editor";
import { EditorFind } from "@stoa/agent-core/file-search";
import { type HighlightStyle, lightHighlightColors } from "@stoa/agent-core/highlight";
import type { FileLocation } from "@stoa/agent-core/host-file-location";
import { text } from "@stoa/agent-core/i18n/text";
import type { ReadonlySourcePresentation } from "@stoa/agent-core/source-budget";
import {
  type Accessor,
  type Child,
  computed,
  effect,
  element,
  onCleanup,
  untrack,
} from "@stoa/view";
import { darkTheme, syntaxVariables } from "../code/palette";
import { FileFind } from "./file-find";

/**
 * A file's text in CodeMirror, on the Pane's surface and ink with its code font, the theme's
 * syntax colors and its find bar: editable, or read-only for a large file.
 */

/** Each highlight role colored by the `--syntax-<role>` variable the frame sets for the theme. */
const roleColors = Object.fromEntries(
  Object.keys(lightHighlightColors).map((role) => [role, `var(--syntax-${role})`]),
) as Record<HighlightStyle, string>;

/** The editor's looks for Stoa's current theme. */
const sourceTheme = computed(() =>
  editorLook({
    dark: darkTheme(),
    background: "var(--surface)",
    text: "var(--foreground)",
    caret: "var(--foreground)",
    mutedText: "var(--muted-foreground)",
    border: "var(--border)",
    selection: "var(--selection)",
    font: "var(--font-code)",
    fontSize: 13,
    tokens: roleColors,
  }),
);

/** Marks a change that came from the file rather than from typing. */
const fromFile = Annotation.define<boolean>();

/** Puts `content` in the editor as one change outside its undo history, keeping the caret. */
function showContent(view: EditorView, content: string, keepCaret: boolean) {
  const next = view.state.toText(content);
  if (view.state.doc.eq(next)) return;
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: next },
    selection: keepCaret
      ? { anchor: Math.min(view.state.selection.main.head, next.length) }
      : undefined,
    annotations: [fromFile.of(true), Transaction.addToHistory.of(false)],
  });
}

/** Markdown reads as prose, so its lines wrap; code keeps its lines. */
const wrapping = (filename: string): Extension =>
  /(?:^|\.)(md|markdown)$/i.test(filename) ? EditorView.lineWrapping : [];

/**
 * Scrolls the lines `location` names to the editor's middle each time it names lines, selecting
 * them when `select`.
 */
function revealLines(view: EditorView, location: Accessor<FileLocation>, select: boolean) {
  effect(() => {
    const { lineStart, lineEnd } = location();
    if (!lineStart) return;
    untrack(() => {
      const { doc } = view.state;
      const first = Math.min(Math.max(lineStart, 1), doc.lines);
      const last = Math.min(Math.max(lineEnd ?? first, first), doc.lines);
      const from = doc.line(first).from;
      view.dispatch({
        selection: select
          ? { anchor: from, head: last > first ? doc.line(last).to : from }
          : undefined,
        effects: EditorView.scrollIntoView(from, { y: "center" }),
      });
    });
  });
}

/** The frame both views draw in, carrying the theme's syntax colors. */
function SourceFrame(props: { children: Child }): Child {
  return (
    <div class="relative flex min-h-0 min-w-0 flex-1" style={() => syntaxVariables()}>
      {props.children}
    </div>
  );
}

interface SourceProps {
  /** The file's path, which names the views and picks the grammar. */
  filename: string;
  location: Accessor<FileLocation>;
  /** Whether the Pane's find shortcut opens this view's find. */
  findListening: Accessor<boolean>;
}

type VimCommandTarget = {
  save(): Promise<boolean>;
  finishSaving(): Promise<boolean>;
  isModified(): boolean;
  close?(options?: { discard?: boolean }): Promise<void> | void;
};

const vimTargets = new WeakMap<EditorView, VimCommandTarget>();
let vimExInstalled = false;

function showVimNotice(cm: CodeMirrorV, message: string) {
  if (!cm.openNotification) return;
  const notice = document.createElement("div");
  notice.className = "cm-vim-message";
  notice.setAttribute("role", "status");
  notice.style.color = "var(--destructive)";
  notice.textContent = message;
  cm.openNotification(notice, { bottom: true, duration: 5000 });
}

function installVimExCommands() {
  if (vimExInstalled) return;
  vimExInstalled = true;
  const targetOf = (cm: CodeMirrorV) => vimTargets.get(cm.cm6);

  Vim.defineEx("write", "w", (cm: CodeMirrorV, params: ExParams) => {
    const target = targetOf(cm);
    if (!target) return;
    if (params.argString?.trim()) {
      showVimNotice(cm, text("panels.file.editor.vimUnsupportedArgs", { command: ":w" }));
      return;
    }
    void target.save();
  });

  Vim.defineEx("quit", "q", (cm: CodeMirrorV, params: ExParams) => {
    const target = targetOf(cm);
    if (!target) return;
    const arg = params.argString?.trim() ?? "";
    if (arg && arg !== "!") {
      showVimNotice(cm, text("panels.file.editor.vimUnsupportedArgs", { command: ":q" }));
      return;
    }
    const force = arg === "!";
    if (!force && target.isModified()) {
      showVimNotice(cm, text("panels.file.editor.vimUnsavedChanges"));
      return;
    }
    void target.close?.({ discard: force });
  });

  const saveAndClose = (command: string) => (cm: CodeMirrorV, params: ExParams) => {
    const target = targetOf(cm);
    if (!target) return;
    if (params.argString?.trim()) {
      showVimNotice(cm, text("panels.file.editor.vimUnsupportedArgs", { command }));
      return;
    }
    void target.finishSaving().then((saved) => {
      if (saved) void target.close?.();
    });
  };

  Vim.defineEx("wq", "wq", saveAndClose(":wq"));
  Vim.defineEx("xit", "x", saveAndClose(":x"));
}

/**
 * The editor of a text file: line numbers, history, the file's grammar, Mod+S to save, Vim keys
 * when chosen (`:w`, `:q`, `:q!`, `:wq`, `:x`), and find. Typing goes to `model` joined with the
 * file's own line breaks; text the model takes from disk replaces the editor's, keeping the caret.
 * It reports the caret's line and column and the Vim mode (null without Vim).
 */
export function FileEditorView(
  props: SourceProps & {
    model: FileEditor;
    vim: Accessor<boolean>;
    closePane?(options?: { discard?: boolean }): Promise<void> | void;
    onCursor(position: { line: number; column: number }): void;
    onVimMode(mode: string | null): void;
  },
): Child {
  const { model, filename } = props;
  const find = new EditorFind();
  const parts = {
    language: new Compartment(),
    wrapping: new Compartment(),
    theme: new Compartment(),
    keys: new Compartment(),
  };
  /** The text the editor holds, as the model last got it from typing or gave it. */
  let typed = untrack(model.state).content;
  const host = element<HTMLDivElement>(
    // biome-ignore lint/a11y/useSemanticElements: the group names the CodeMirror editor inside it.
    <div
      data-pmono=""
      data-testid="file-source-editor"
      role="group"
      aria-label={text("panels.file.editor.sourceEditorLabel", { path: filename })}
      class="sticky min-h-0 flex-1 overflow-hidden"
    />,
  );
  const view = new EditorView({
    parent: host,
    state: EditorState.create({
      doc: typed,
      extensions: [
        parts.language.of(untrack(() => editorGrammar(filename))?.extension ?? []),
        parts.wrapping.of(wrapping(filename)),
        parts.theme.of(untrack(sourceTheme)),
        parts.keys.of(untrack(props.vim) ? vim() : []),
        find.editorExtension,
        ...editingExtensions(() => void model.save()),
        EditorView.updateListener.of((update) => {
          const typing =
            update.docChanged &&
            !update.transactions.some((transaction) => transaction.annotation(fromFile));
          if (typing) {
            typed = update.state.doc.sliceString(0, undefined, untrack(model.state).lineBreak);
            model.edit(typed);
          }
          if (update.docChanged || update.selectionSet) {
            const caret = update.state.selection.main.head;
            const line = update.state.doc.lineAt(caret);
            props.onCursor({ line: line.number, column: caret - line.from + 1 });
          }
        }),
      ],
    }),
  });
  let alive = true;
  vimTargets.set(view, {
    save: () => model.save(),
    finishSaving: () => model.finishSaving(),
    isModified: () => untrack(model.state).modified,
    close: props.closePane,
  });
  onCleanup(() => {
    alive = false;
    vimTargets.delete(view);
    view.destroy();
  });

  // Text the model takes from disk, applied once the update that may have caused it is done.
  let queued = false;
  effect(() => {
    const { content } = model.state();
    if (content === typed || queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      const latest = untrack(model.state).content;
      if (!alive || latest === typed) return;
      typed = latest;
      showContent(view, latest, true);
    });
  });
  props.onCursor({ line: 1, column: 1 });

  revealLines(view, props.location, true);
  effect(() => {
    const grammar = editorGrammar(filename);
    const theme = sourceTheme();
    untrack(() =>
      view.dispatch({
        effects: [
          parts.language.reconfigure(grammar?.extension ?? []),
          parts.wrapping.reconfigure(wrapping(filename)),
          parts.theme.reconfigure(theme),
        ],
      }),
    );
  });
  effect(() => {
    const on = props.vim();
    untrack(() => {
      if (on) installVimExCommands();
      view.dispatch({ effects: parts.keys.reconfigure(on ? vim() : []) });
      const keys = on ? getCM(view) : null;
      if (!keys) return props.onVimMode(null);
      const changed = ({ mode }: { mode?: string }) =>
        props.onVimMode((mode ?? "normal").toUpperCase());
      keys.on("vim-mode-change", changed);
      changed({ mode: "normal" });
      onCleanup(() => keys.off("vim-mode-change", changed));
    });
  });

  return (
    <SourceFrame>
      {host}
      <FileFind model={find} editor={() => view} listening={props.findListening} />
    </SourceFrame>
  );
}

/**
 * A text file too large to edit, read-only: highlighted in its grammar up to a size, plain above
 * it. It shows the file's current text and can be searched.
 */
export function FileSourceView(
  props: SourceProps & {
    content: Accessor<string>;
    presentation: ReadonlySourcePresentation;
  },
): Child {
  const { filename } = props;
  const highlighted = props.presentation === "highlighted";
  const find = new EditorFind();
  const parts = { theme: new Compartment(), language: new Compartment() };
  const host = element<HTMLDivElement>(
    <div class="min-h-0 flex-1 overflow-hidden" data-testid="file-source-editor" />,
  );
  const view = new EditorView({
    parent: host,
    state: EditorState.create({
      doc: untrack(props.content),
      extensions: [
        find.editorExtension,
        parts.theme.of(untrack(sourceTheme)),
        parts.language.of(
          highlighted ? (untrack(() => editorGrammar(filename))?.extension ?? []) : [],
        ),
        EditorView.editable.of(false),
        EditorState.readOnly.of(true),
        EditorView.contentAttributes.of({
          tabindex: "0",
          "aria-label": text("panels.file.editor.sourceLabel", { path: filename }),
        }),
      ],
    }),
  });
  onCleanup(() => view.destroy());

  effect(() => {
    const content = props.content();
    untrack(() => showContent(view, content, false));
  });
  effect(() => {
    const theme = sourceTheme();
    const grammar = highlighted ? editorGrammar(filename) : null;
    untrack(() =>
      view.dispatch({
        effects: [
          parts.theme.reconfigure(theme),
          parts.language.reconfigure(grammar?.extension ?? []),
        ],
      }),
    );
  });
  revealLines(view, props.location, false);

  return (
    <SourceFrame>
      {host}
      <FileFind model={find} editor={() => view} listening={props.findListening} />
    </SourceFrame>
  );
}
