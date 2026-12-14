import type { HighlightToken } from "@stoa/agent-core/highlight";
import { type Accessor, type Child, computed, For } from "@stoa/view";
import { roleClass, syntaxVariables } from "./palette";

/** The code face, one source line per line, never wrapping. */
export const CODE_FACE = "font-(family-name:--font-code) text-code whitespace-pre";
export const CODE_LINE = `${CODE_FACE} text-foreground`;

/** Colored tokens of one line. */
export function Tokens(props: { tokens: readonly HighlightToken[] }): Child {
  return props.tokens.map((token) => {
    const cls = roleClass(token.style);
    return cls ? <span class={cls}>{token.text}</span> : token.text;
  });
}

/** Writes one line's highlighted tokens directly into `element` without reactive wrappers. */
export function renderLineTokens(
  element: HTMLElement,
  tokens: readonly HighlightToken[],
  previous: readonly HighlightToken[] = [],
): void {
  let index = 0;
  let keep = 0;
  while (index < previous.length && index < tokens.length) {
    const old = previous[index];
    const token = tokens[index];
    if (!old || !token || old.style !== token.style) break;
    if (old.text !== token.text) {
      // Pacing often reveals just a few more characters of the same token.
      if (!old.text || !token.text.startsWith(old.text)) break;
      const child = element.childNodes[keep];
      const text = child instanceof Text ? child : child?.firstChild;
      if (!(text instanceof Text)) break;
      text.appendData(token.text.slice(old.text.length));
    }
    if (token.text) keep++;
    index++;
  }
  if (keep === 0) element.textContent = "";
  else while (element.childNodes.length > keep) element.lastChild?.remove();
  if (index === tokens.length) return;
  const fragment = document.createDocumentFragment();
  for (; index < tokens.length; index++) {
    const token = tokens[index];
    if (!token?.text) continue;
    const cls = roleClass(token.style);
    if (cls) {
      const span = document.createElement("span");
      span.className = cls;
      span.textContent = token.text;
      fragment.appendChild(span);
    } else {
      fragment.appendChild(document.createTextNode(token.text));
    }
  }
  element.appendChild(fragment);
}

/** Keeps an empty line one line tall. */
const EMPTY_LINE = "​";

function Line(props: { tokens: Accessor<readonly HighlightToken[]> }): Child {
  return (
    <div class={`${CODE_LINE} select-text`}>
      {() => {
        const tokens = props.tokens();
        return tokens.some((token) => token.text) ? <Tokens tokens={tokens} /> : EMPTY_LINE;
      }}
    </div>
  );
}

/**
 * Lines of a file in its syntax colors (what a tool call read or wrote), each on one line. Given
 * the number of the first line, a muted gutter that selection skips numbers them, at least two
 * digits wide.
 */
export function CodeLines(props: {
  lines: Accessor<readonly (readonly HighlightToken[])[]>;
  firstLine?: Accessor<number | undefined>;
}): Child {
  const first = () => props.firstLine?.();
  const width = computed(() => {
    const start = first();
    return start === undefined ? 0 : Math.max(2, String(start + props.lines().length - 1).length);
  });
  return (
    <div data-pmono="" style={syntaxVariables}>
      <For each={props.lines} keyBy={(_, index) => index}>
        {(tokens, index) => (
          <>
            {() => {
              const start = first();
              if (start === undefined) return <Line tokens={tokens} />;
              return (
                <div class="flex min-h-5 flex-row">
                  <div class={`shrink-0 ${CODE_FACE} text-muted-foreground opacity-60 select-none`}>
                    {() => `${String(start + index()).padStart(width())} `}
                  </div>
                  <Line tokens={tokens} />
                </div>
              );
            }}
          </>
        )}
      </For>
    </div>
  );
}
