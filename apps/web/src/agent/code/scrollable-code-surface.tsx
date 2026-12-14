import { type Accessor, type Child, computed, For } from "@stoa/view";
import { cn } from "@/lib/utils";

/** The Host's surface steps as Stoa's fills: the sheet, the field and the selected fill. */
const FILLS = {
  surface0: "bg-surface",
  surface1: "bg-field",
  surface2: "bg-interactive-selected",
} as const;

export interface CodeSurfaceProps {
  text: string;
  /** Past this height in px the card scrolls down inside itself. */
  maxHeight?: number;
  /** Lines scroll sideways inside the card; off, they wrap. */
  horizontal?: boolean;
  selectable?: boolean;
  fill?: keyof typeof FILLS;
  /** A hairline frame with rounded corners. */
  bordered?: boolean;
  testID?: string;
}

/** Keeps an empty line one line tall. */
const BLANK = "​";

/**
 * Text shown as code on a card of its own, such as the preview a question's option carries: the
 * code face on a filled card (the field unless `fill` says otherwise) with a hairline frame. Every
 * line of the text, empty ones too, keeps a line of its own.
 */
export function ScrollableCodeSurface(props: Accessor<CodeSurfaceProps>): Child {
  const wraps = computed(() => props().horizontal === false);
  const face = computed(() =>
    cn(
      "font-(family-name:--font-code) text-code text-foreground",
      wraps() ? "whitespace-pre-wrap break-words" : "whitespace-pre",
      props().selectable === false ? "select-none" : "select-text",
    ),
  );
  const lines = computed(() => props().text.split("\n"), {
    equals: (before, after) =>
      before.length === after.length && before.every((line, index) => line === after[index]),
  });
  const body = (
    <div data-pmono="">
      <For each={lines} keyBy={(_, index) => index}>
        {(line) => (
          <div data-pmono="" class={face}>
            {() => line() || BLANK}
          </div>
        )}
      </For>
    </div>
  );
  return (
    <div
      data-pmono=""
      data-testid={() => props().testID}
      class={computed(() =>
        cn(
          "flex min-h-0 shrink flex-col overflow-hidden",
          FILLS[props().fill ?? "surface1"],
          props().bordered !== false && "rounded-md border border-border",
        ),
      )}
    >
      <div
        class="min-h-0 shrink overflow-y-auto"
        style={computed(() => {
          const height = props().maxHeight;
          return height === undefined ? undefined : `max-height: ${height}px;`;
        })}
      >
        <div class="px-4 py-3">
          {() => (wraps() ? body : <div class="overflow-x-auto">{body}</div>)}
        </div>
      </div>
    </div>
  );
}
