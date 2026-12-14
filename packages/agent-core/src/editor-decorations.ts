import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import {
  bracketMatching,
  defaultHighlightStyle,
  HighlightStyle as EditorHighlightStyle,
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language";
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { type HighlightStyle, syntaxRoles } from "@stoa/agent-core/highlight";

/** The colors and type of a source editor, as CSS values. */
export type EditorLook = {
  dark: boolean;
  background: string;
  text: string;
  caret: string;
  /** Line numbers. */
  mutedText: string;
  border: string;
  selection: string;
  font: string;
  /** In pixels. */
  fontSize: number;
  /** The color of each kind of highlighted code. */
  tokens: Record<HighlightStyle, string>;
};

/** Plain editing: line numbers, undo history, bracket matching, auto-indent and the active line. */
const editing = [
  lineNumbers(),
  history(),
  drawSelection(),
  indentOnInput(),
  bracketMatching(),
  highlightActiveLine(),
  syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
];

/** Editing with CodeMirror's standard keys (Tab indents) and Mod-s calling `save`. */
export function editingExtensions(save: () => void) {
  const saveKey = {
    key: "Mod-s",
    preventDefault: true,
    run: () => {
      save();
      return true;
    },
  };
  return [editing, keymap.of([saveKey, indentWithTab, ...defaultKeymap, ...historyKeymap])];
}

/** The editor drawn in `look`, with its code highlighted in the look's token colors. */
export function editorLook(look: EditorLook) {
  const { background, text, caret, selection } = look;
  const plain = { backgroundColor: background, color: text };
  const selected = { backgroundColor: selection };
  const theme = EditorView.theme(
    {
      "&": { ...plain, height: "100%", fontFamily: look.font, fontSize: `${look.fontSize}px` },
      ".cm-scroller": { overflow: "auto", fontFamily: look.font, lineHeight: "1.45" },
      ".cm-content": { caretColor: text, padding: "16px 0" },
      ".cm-gutters": {
        backgroundColor: background,
        color: look.mutedText,
        borderRight: `1px solid ${look.border}`,
      },
      ".cm-activeLine": { backgroundColor: "transparent" },
      ".cm-activeLineGutter": { backgroundColor: "transparent", color: text },
      ".cm-panels": plain,
      ".cm-panels-top": { borderBottom: "none" },
      ".cm-panels-bottom": { borderTop: `1px solid ${look.border}` },
      ".cm-vim-panel": {
        padding: "4px 12px",
        fontFamily: look.font,
        fontSize: `${look.fontSize}px`,
      },
      ".cm-vim-panel input": {
        color: text,
        backgroundColor: "transparent",
        outline: "none",
      },
      ".cm-searchMatch": selected,
      ".cm-searchMatch-selected": { ...selected, outline: `1px solid ${caret}` },
      ".cm-cursor, .cm-dropCursor": { borderLeftColor: caret },
      "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": selected,
      ".cm-selectionBackground, ::selection": selected,
      "&.cm-focused": { outline: "none" },
    },
    { dark: look.dark },
  );
  const highlight = EditorHighlightStyle.define(
    syntaxRoles.map(({ tag, role }) => ({ tag, color: look.tokens[role] })),
  );
  return [theme, syntaxHighlighting(highlight)];
}
