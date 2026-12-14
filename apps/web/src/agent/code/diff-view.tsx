import { text } from "@stoa/agent-core/i18n/text";
import type { DiffRow, DiffRowKind } from "@stoa/agent-core/line-diff";
import { type Accessor, type Child, For, type MaybeAccessor, read, Show } from "@stoa/view";
import { cn } from "@/lib/utils";
import { CODE_LINE, Tokens } from "./code-lines";
import { syntaxVariables } from "./palette";

/** Each row's fill: Stoa's diff tints for what the edit removed and added, the field otherwise. */
const rowFill: Record<DiffRowKind, string> = {
  kept: "bg-field",
  marker: "bg-field",
  removed: "bg-(--diff-removed-surface)",
  added: "bg-(--diff-added-surface)",
};

/** The deeper tint of the words a rewritten line changed. */
const changedWords: Partial<Record<DiffRowKind, string>> = {
  removed: "bg-destructive/35",
  added: "bg-success/40",
};

function rowText(row: DiffRow): Child {
  if (row.colors)
    return (
      <div class={CODE_LINE}>
        <span class={row.kind === "kept" ? "text-muted-foreground" : undefined}>{row.sign}</span>
        <Tokens tokens={row.colors} />
      </div>
    );
  if (row.words)
    return (
      <div class={CODE_LINE}>
        <span>{row.sign}</span>
        {row.words.map((word) => (
          <span class={word.changed ? changedWords[row.kind] : undefined}>{word.text}</span>
        ))}
      </div>
    );
  const quiet = row.kind === "kept" || row.kind === "marker";
  return <div class={cn(CODE_LINE, quiet && "text-muted-foreground")}>{row.sign + row.text}</div>;
}

function Row(props: { row: Accessor<DiffRow> }): Child {
  return <div class={() => `py-1 ${rowFill[props.row().kind]}`}>{() => rowText(props.row())}</div>;
}

/**
 * An edit in the code face: markers and kept lines muted on the field fill, removed and added lines
 * on Stoa's diff tints with the words a rewrite changed tinted deeper, or in the file's syntax
 * colors once its grammar has colored them. Every row's fill reaches the widest line; the diff
 * scrolls sideways, and down inside itself when it fills the height it is given. Without rows it
 * says the edit changed nothing.
 */
export function DiffView(props: {
  rows: Accessor<readonly DiffRow[]>;
  fill?: MaybeAccessor<boolean>;
}): Child {
  const fill = () => read(props.fill) ?? false;
  return (
    <Show
      when={() => props.rows().length > 0}
      fallback={
        <div class="flex items-center justify-center p-4">
          <span class="text-ui text-muted-foreground">{text("diffViewer.empty")}</span>
        </div>
      }
    >
      <div class={() => cn("overflow-y-auto", fill() && "flex min-h-0 flex-1 flex-col")}>
        <div class={() => cn("pb-3", fill() && "shrink-0 grow")}>
          {/* Rows at least as wide as the view, scrolling on past it by the trailing gap. */}
          <div class="@container overflow-x-auto">
            <div class="flex w-max flex-col pr-4">
              <div data-pmono="" class="min-w-[100cqw] p-3" style={syntaxVariables}>
                <For each={props.rows} keyBy={(_, index) => index}>
                  {(row) => <Row row={row} />}
                </For>
              </div>
            </div>
          </div>
        </div>
      </div>
    </Show>
  );
}
