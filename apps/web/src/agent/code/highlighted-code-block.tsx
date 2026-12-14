import {
  CODE_TAIL_BREAKS,
  codeBlockCopyMarks,
  copyMarks,
} from "@stoa/agent-core/assistant-selection-copy/markup";
import { setStringAsync } from "@stoa/agent-core/clipboard";
import { isNarrowWindow } from "@stoa/agent-core/constants/layout";
import {
  createStreamingHighlighter,
  getLanguageForFile,
  type HighlightToken,
  isLanguageSupported,
} from "@stoa/agent-core/highlight";
import { text } from "@stoa/agent-core/i18n/text";
import { syntaxGrammar } from "@stoa/agent-core/syntax";
import { MAX_HIGHLIGHT_CHARS, tokenizeToLines } from "@stoa/agent-core/utils/highlight-cache";
import { type Accessor, type Child, computed, effect, onCleanup, signal } from "@stoa/view";
import { cn } from "@/lib/utils";
import { Check, Copy } from "@/ui/icons";
import { mediaQuery } from "@/ui/media";
import { ICON_BUTTON_GLYPH_SIZE, IconButton } from "../controls/icon-button";
import { renderLineTokens } from "./code-lines";
import { dataAttributes } from "./data-set";
import { syntaxVariables } from "./palette";
import {
  applyLineHighlights,
  clearLineHighlights,
  type LineHighlightEntry,
  supportsCustomHighlights,
} from "./syntax-highlights";

/** Resolves the fence's first word through the syntax catalog used by file previews. */
function fenceLanguageToken(info: string | null | undefined): string | null {
  const name = info?.trim().split(/\s+/, 1)[0]?.replace(/^\./, "").toLowerCase();
  switch (name) {
    // Keep the bundled grammars available on the first paint.
    case "javascript":
      return "js";
    case "typescript":
      return "ts";
    // The catalog calls this language "Go".
    case "golang":
      return "go";
    default:
      return name || null;
  }
}

type Line = readonly HighlightToken[];

const sameLine = (left: Line, right: Line) =>
  left.length === right.length &&
  left.every(
    (token, index) => token.text === right[index]?.text && token.style === right[index]?.style,
  );

/** A fine mouse or trackpad pointer that can hover. */
const finePointer = mediaQuery("(hover: hover) and (pointer: fine)");

/**
 * A fenced code block in an answer: the code face on the selected fill, colored with the grammar
 * its language names once that grammar has loaded. The code scrolls beside the corner actions.
 * Copy shows while the block is pointed at or holds focus, and always on touch or narrow screens.
 * Copying leaves out the trailing line
 * breaks, which would run the last line in a terminal, and says Copied for a moment.
 *
 * As the code streams in, a line that reads the same keeps its elements.
 */
export function HighlightedCodeBlock(props: {
  code: Accessor<string>;
  language: Accessor<string | null | undefined>;
  streaming?: Accessor<boolean>;
  action?: Child;
}): Child {
  const shown = () => {
    const code = props.code();
    return code.endsWith("\n") ? code.slice(0, -1) : code;
  };
  const languageToken = computed(() => fenceLanguageToken(props.language()));
  const incremental = createStreamingHighlighter();
  onCleanup(() => incremental.reset());
  let previous: readonly Line[] = [];
  const lines = computed(() => {
    const language = languageToken();
    const source = shown();
    // Read again once the grammar arrives.
    const grammar = syntaxGrammar(language ? `source.${language}` : null);
    const streaming = props.streaming?.() === true;
    let next: HighlightToken[][] | null;
    if (streaming) {
      if (!language || source.length > MAX_HIGHLIGHT_CHARS) {
        incremental.reset();
        next = null;
      } else {
        const filename = `source.${language}`;
        if (isLanguageSupported(filename) && !(grammar ?? getLanguageForFile(filename))) {
          incremental.reset();
          next = source.split("\n").map((line): HighlightToken[] => [{ text: line, style: null }]);
        } else {
          try {
            next = incremental.highlight(source, filename);
          } catch {
            incremental.reset();
            next = null;
          }
        }
      }
    } else {
      // Release incremental parse-tree state once the fence settles, and share the final result.
      incremental.reset();
      next = tokenizeToLines(source, language, grammar, "shared");
    }
    const kept = (next ?? []).map((line, index) => {
      const before = previous[index];
      return before && (before === line || sameLine(before, line)) ? before : line;
    });
    previous = kept;
    return next ? kept : null;
  });
  const copyMarkers = computed(() => dataAttributes(codeBlockCopyMarks(props.language())));
  const mountCode = (container: HTMLDivElement) => {
    const canCompact = supportsCustomHighlights();
    let compact = false;
    let mode: "none" | "plain" | "lines" = "none";
    let plainNode: Text | null = null;
    const rows: {
      line: Line;
      el: HTMLDivElement;
      sep: HTMLSpanElement | null;
      hl: LineHighlightEntry | null;
    }[] = [];

    const clearRows = () => {
      if (compact) {
        for (let i = 0; i < rows.length; i++) clearLineHighlights(rows[i]?.hl);
      }
      rows.length = 0;
      compact = false;
    };

    effect(() => {
      const next = lines();
      if (next === null) {
        const content = shown();
        if (mode !== "plain") {
          clearRows();
          container.textContent = "";
          plainNode = document.createTextNode(content);
          container.appendChild(plainNode);
          mode = "plain";
        } else if (plainNode && plainNode.data !== content) {
          plainNode.data = content;
        }
        return;
      }
      if (mode === "plain") {
        container.textContent = "";
        plainNode = null;
      }
      mode = "lines";
      // Keep the renderer of a mounted line stable: selection and Find point into its text.
      // Newly opened, already settled code can use compact ranges immediately.
      if (!rows.length) compact = canCompact && !props.streaming?.();
      const keep = Math.min(rows.length, next.length);
      for (let i = 0; i < keep; i++) {
        const entry = rows[i];
        const line = next[i];
        if (entry && line && entry.line !== line) {
          if (compact) entry.hl = applyLineHighlights(entry.el, line, entry.hl);
          else renderLineTokens(entry.el, line, entry.line);
          entry.line = line;
        }
      }
      if (rows.length > next.length) {
        for (let i = rows.length - 1; i >= next.length; i--) {
          const entry = rows[i];
          if (compact) clearLineHighlights(entry?.hl);
          entry?.el.remove();
          entry?.sep?.remove();
        }
        rows.length = next.length;
      } else if (next.length > rows.length) {
        const fragment = next.length - rows.length > 1 ? document.createDocumentFragment() : null;
        const target: Node = fragment ?? container;
        for (let i = rows.length; i < next.length; i++) {
          const line = next[i];
          if (!line) continue;
          let sep: HTMLSpanElement | null = null;
          if (i > 0) {
            sep = document.createElement("span");
            sep.className = "hidden";
            sep.textContent = "\n";
            target.appendChild(sep);
          }
          const el = document.createElement("div");
          el.className = "min-h-5";
          let hl: LineHighlightEntry | null = null;
          if (compact) hl = applyLineHighlights(el, line);
          else renderLineTokens(el, line);
          target.appendChild(el);
          rows.push({ line, el, sep, hl });
        }
        if (fragment) container.appendChild(fragment);
      }
    });
    onCleanup(() => {
      clearRows();
      plainNode = null;
    });
  };
  return (
    <div
      data-stoa-markdown-tag={() => copyMarkers()["data-stoa-markdown-tag"]}
      data-stoa-markdown-language={() => copyMarkers()["data-stoa-markdown-language"]}
      data-pmono=""
      class="group/code content-action-layout rounded-md bg-interactive-selected p-3"
      data-action-placement="corner"
      style={syntaxVariables}
    >
      <span
        {...dataAttributes(copyMarks.ignore)}
        data-content-actions=""
        class="flex items-start gap-1"
      >
        {props.action}
        <CopyCode code={props.code} />
      </span>
      <div
        ref={mountCode}
        {...dataAttributes(copyMarks.code)}
        class="min-w-0 overflow-x-auto font-(family-name:--font-code) text-code whitespace-pre text-foreground select-text"
      />
    </div>
  );
}

const COPIED_FOR = 1_500;

function CopyCode(props: { code: Accessor<string> }): Child {
  // The code that was copied last, while the action says so.
  const copied = signal<string | undefined>(undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  onCleanup(() => {
    attempt++;
    clearTimeout(timer);
  });
  const done = () => copied() !== undefined && copied() === props.code();
  const copy = async () => {
    const code = props.code();
    const content = code.replace(CODE_TAIL_BREAKS, "");
    if (!content) return;
    const current = ++attempt;
    await setStringAsync(content);
    if (current !== attempt) return;
    clearTimeout(timer);
    copied.set(code);
    timer = setTimeout(() => copied.set(undefined), COPIED_FOR);
  };
  const always = () => isNarrowWindow() || !finePointer();
  return (
    <span
      class={() =>
        cn(
          "flex",
          !always() &&
            "pointer-events-none opacity-0 group-hover/code:pointer-events-auto group-hover/code:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100",
        )
      }
    >
      <IconButton
        keepSizeOnTouch
        label={() => text(done() ? "message.actions.copied" : "message.actions.copyCode")}
        onPress={() => void copy()}
      >
        {() => {
          const Glyph = done() ? Check : Copy;
          return <Glyph size={ICON_BUTTON_GLYPH_SIZE} />;
        }}
      </IconButton>
    </span>
  );
}
