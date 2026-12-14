import type { ExplorerEntry } from "@stoa/agent-core/file-explorer";
import { text } from "@stoa/agent-core/i18n/text";
import { type Accessor, type Child, onCleanup, signal } from "@stoa/view";
import { cn } from "@/lib/utils";
import { Input } from "@/ui/input";
import { LoadingSpinner } from "../display/loading-spinner";
import { PANE_EDGE_INSET, TREE_ROW, TreeChevron, treeRowInset } from "../display/tree-primitives";
import { FileKindIcon } from "../icons/file-kind-icon";

/** How long a pointer rests on a row before it counts as held: 450ms after a 50ms press delay. */
const HOLD_MS = 500;
/** How far a resting pointer may wander before the hold is off. */
const HOLD_SLOP = 10;

/** A row's padding: its depth's indent, the inset its glyphs end at, and the tree's row height. */
function rowPadding(depth: number): Record<string, string> {
  return {
    "padding-left": `${treeRowInset(depth)}px`,
    "padding-right": `${PANE_EDGE_INSET}px`,
    "padding-block": `${TREE_ROW.block}px`,
  };
}

const NAME_LINE = { gap: `${TREE_ROW.glyphGap}px` };
const GLYPH_BOX = { width: `${TREE_ROW.glyph}px`, height: `${TREE_ROW.glyph}px` };

/** Whether the user has text selected, which a press that ends the selection keeps. */
function selectingText(): boolean {
  const selection = window.getSelection();
  return Boolean(selection && !selection.isCollapsed && selection.toString().length > 0);
}

/**
 * An entry of the explorer's tree: a folder's chevron (a spinner while it is listed) or a file's
 * icon, then its name, indented by its depth. A click presses it; a
 * pointer held still for half a second holds it, and the click that ends a hold does not press it,
 * nor does a click with Alt. A secondary click (Android's long press is one) asks for its menu. The
 * selected row takes Stoa's selected fill, and the pointed-at row's name its full ink.
 */
export function ExplorerRow(props: {
  entry: ExplorerEntry;
  depth: number;
  selected: Accessor<boolean>;
  open: Accessor<boolean>;
  listing: Accessor<boolean>;
  tabbable: Accessor<boolean>;
  ref(element: HTMLElement): void;
  onFocus(): void;
  onKeyDown(event: KeyboardEvent): void;
  children?: Child;
  onPress(entry: ExplorerEntry): void;
  onHold(entry: ExplorerEntry): void;
  onMenu(entry: ExplorerEntry): void;
}): Child {
  const { entry } = props;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let origin: { x: number; y: number } | null = null;
  let held = false;
  const ownRow = (event: Event) =>
    event.target instanceof Element &&
    event.target.closest('[role="treeitem"]') === event.currentTarget;
  const release = () => {
    clearTimeout(timer);
    timer = undefined;
    origin = null;
  };
  onCleanup(release);
  const press = () => {
    if (!selectingText()) props.onPress(entry);
  };
  const glyph =
    entry.kind === "directory" ? (
      () =>
        props.listing() ? (
          <span class="text-muted-foreground">
            <LoadingSpinner size={TREE_ROW.spinner} color="currentColor" />
          </span>
        ) : (
          <TreeChevron expanded={props.open()} />
        )
    ) : (
      <FileKindIcon fileName={entry.name} size={TREE_ROW.glyph} />
    );
  return (
    <div
      ref={props.ref}
      role="treeitem"
      tabIndex={() => (props.tabbable() ? 0 : -1)}
      aria-label={entry.name}
      aria-level={props.depth + 1}
      aria-expanded={entry.kind === "directory" ? props.open : undefined}
      aria-selected={props.selected}
      class="focus-visible:outline-none! focus-visible:[&>.explorer-row]:outline-2 focus-visible:[&>.explorer-row]:-outline-offset-2 focus-visible:[&>.explorer-row]:outline-focus"
      onFocus={props.onFocus}
      onPointerDown={(event) => {
        if (!ownRow(event) || !event.isPrimary || event.button !== 0) return;
        release();
        held = false;
        origin = { x: event.clientX, y: event.clientY };
        timer = setTimeout(() => {
          timer = undefined;
          held = true;
          props.onHold(entry);
        }, HOLD_MS);
      }}
      onPointerMove={(event) => {
        if (
          ownRow(event) &&
          origin &&
          Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > HOLD_SLOP
        )
          release();
      }}
      onPointerUp={release}
      onPointerCancel={release}
      onClick={(event) => {
        event.stopPropagation();
        if (held) {
          held = false;
          event.preventDefault();
        } else if (!event.altKey) press();
      }}
      onKeyDown={(event) => {
        if (event.target === event.currentTarget) props.onKeyDown(event);
      }}
      onContextMenu={(event) => {
        if (ownRow(event)) props.onMenu(entry);
      }}
    >
      <div
        class={() =>
          cn(
            "explorer-row group/row flex min-w-0 select-none items-center hover:bg-interactive-hover active:bg-interactive-pressed",
            props.selected() && "bg-interactive-selected",
          )
        }
        style={{ ...rowPadding(props.depth), ...NAME_LINE }}
      >
        <div class="flex shrink-0 items-center justify-center" style={GLYPH_BOX}>
          {glyph}
        </div>
        <span class="min-w-0 flex-1 truncate text-ui leading-4 text-foreground opacity-76 group-hover/row:opacity-100">
          {entry.name}
        </span>
      </div>
      {props.children}
    </div>
  );
}

/**
 * The field that names a new entry, or renames one, in the row it takes. It holds the cursor as it
 * appears, a rename with the whole name selected. Enter outside an IME composition, or leaving the
 * field, applies the trimmed name once; an empty name or Escape drops the edit. The keys typed stay
 * with the field.
 */
export function NameFieldRow(props: {
  depth: number;
  kind: ExplorerEntry["kind"];
  /** The name being changed; a new entry starts empty. */
  current?: string;
  open?: Accessor<boolean>;
  children?: Child;
  onCommit(name: string): void;
  onCancel(): void;
}): Child {
  const typed = signal(props.current ?? "");
  let settled = false;
  const settle = (value: string) => {
    if (settled) return;
    settled = true;
    const name = value.trim();
    if (name) props.onCommit(name);
    else props.onCancel();
  };
  const renaming = props.current !== undefined;
  return (
    <div role="treeitem" tabIndex={-1} aria-level={props.depth + 1} aria-expanded={props.open}>
      <div class="flex min-w-0 items-center" style={{ ...rowPadding(props.depth), ...NAME_LINE }}>
        <div class="flex shrink-0 items-center justify-center" style={GLYPH_BOX}>
          {props.kind === "directory"
            ? () => <TreeChevron expanded={props.open?.() ?? false} />
            : () => <FileKindIcon fileName={typed() || "untitled"} size={TREE_ROW.glyph} />}
        </div>
        <Input
          ref={(field: HTMLInputElement) =>
            queueMicrotask(() => {
              if (field.isConnected) field.focus();
            })
          }
          defaultValue={props.current ?? ""}
          placeholder={text(
            props.kind === "directory"
              ? "workspace.fileExplorer.draft.folderPlaceholder"
              : "workspace.fileExplorer.draft.filePlaceholder",
          )}
          autocapitalize="none"
          autocorrect="off"
          spellcheck={false}
          class="min-w-0 flex-1"
          onInput={(event) => typed.set(event.currentTarget.value)}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === "Escape") {
              settled = true;
              props.onCancel();
              return;
            }
            const composing = event.isComposing || event.keyCode === 229;
            if (event.key !== "Enter" || event.shiftKey || composing) return;
            event.preventDefault();
            const field = event.currentTarget;
            settle(field.value);
            setTimeout(() => field.blur(), 0);
          }}
          onBlur={(event) => settle(event.currentTarget.value)}
          onFocus={
            renaming
              ? (event) => {
                  const field = event.currentTarget;
                  setTimeout(() => {
                    if (document.activeElement === field) field.select();
                  }, 0);
                }
              : undefined
          }
        />
      </div>
      {props.children}
    </div>
  );
}
