import {
  columnLabel,
  type Delimiter,
  insertTableColumn,
  insertTableRow,
  parseDelimitedTable,
  removeTableColumn,
  removeTableRow,
  updateTableCell,
} from "@stoa/agent-core/delimited-table";
import { text } from "@stoa/agent-core/i18n/text";
import { isComposingKey, isSaveKey } from "@stoa/agent-core/input-keyboard";
import { onMac } from "@stoa/agent-core/shortcut-labels";
import { ICON_SIZE } from "@stoa/agent-core/ui-tokens";
import {
  type Accessor,
  type Child,
  computed,
  effect,
  onCleanup,
  signal,
  untrack,
} from "@stoa/view";
import { cn } from "@/lib/utils";
import { Button as StoaButton } from "@/ui/button";
import { AlertTriangle, Plus, Trash2 } from "@/ui/icons";
import { Input } from "@/ui/input";
import { Textarea } from "@/ui/textarea";
import { Button } from "../controls/button";

const ROW_HEIGHT = 32;
const OVERSCAN = 12;
const MAX_HISTORY = 50;

type CellCoord = { row: number; col: number };

export interface DelimitedTableViewProps {
  source: Accessor<string>;
  delimiter: Delimiter;
  /** Present for editable files (<= 1 MiB); omitted for read-only large files. */
  onEdit?: (nextContent: string) => void;
  /** Registers a flush callback so saving commits any in-progress cell edit first. */
  onRegisterFlush?: (flush: () => void) => () => void;
  /** Switches to the Source tab (used when CSV/TSV parsing fails). */
  openSource(): void;
}

const sameCoord = (a: CellCoord | null, b: CellCoord | null) =>
  a === b || (a !== null && b !== null && a.row === b.row && a.col === b.col);

/**
 * Editable (or read-only for large files) table view for CSV and TSV files. Keeps the file's text
 * as the single source of truth via `onEdit`, virtualizes body rows for large tables, and falls
 * back with a clear error + Source button on malformed quotes.
 */
export function DelimitedTableView(props: DelimitedTableViewProps): Child {
  const editable = Boolean(props.onEdit);
  const parsed = computed(() => parseDelimitedTable(props.source(), props.delimiter));
  const selected = signal<CellCoord | null>(null, { equals: sameCoord });
  const editing = signal<CellCoord | null>(null, { equals: sameCoord });
  const draft = signal("");
  const scrollTop = signal(0);
  const viewportHeight = signal(600);

  let scrollEl: HTMLDivElement | null = null;
  let cancelling = false;
  const undoStack: string[] = [];
  const redoStack: string[] = [];

  const applyEdit = (nextContent: string) => {
    const onEdit = props.onEdit;
    if (!onEdit) return;
    const current = untrack(props.source);
    if (nextContent === current) return;
    undoStack.push(current);
    if (undoStack.length > MAX_HISTORY) undoStack.shift();
    redoStack.length = 0;
    onEdit(nextContent);
  };

  const undo = () => {
    const onEdit = props.onEdit;
    if (!onEdit || undoStack.length === 0) return;
    const previous = undoStack.pop() as string;
    redoStack.push(untrack(props.source));
    onEdit(previous);
  };

  const redo = () => {
    const onEdit = props.onEdit;
    if (!onEdit || redoStack.length === 0) return;
    const next = redoStack.pop() as string;
    undoStack.push(untrack(props.source));
    onEdit(next);
  };

  const commitEdit = () => {
    const active = untrack(editing);
    if (!active || cancelling) return;
    const table = untrack(parsed);
    editing.set(null);
    if (!table.ok || !props.onEdit) return;
    const current = table.rows[active.row]?.[active.col] ?? "";
    const next = untrack(draft);
    if (next === current) return;
    applyEdit(updateTableCell(table, active.row, active.col, next));
  };

  if (props.onRegisterFlush) {
    onCleanup(props.onRegisterFlush(commitEdit));
  }
  onCleanup(commitEdit);

  // Keep selection and editing within table bounds after external reloads or row/column deletion.
  effect(() => {
    const result = parsed();
    untrack(() => {
      if (!result.ok || result.rows.length === 0 || result.columnCount === 0) {
        selected.set(null);
        editing.set(null);
        return;
      }
      const clamp = (coord: CellCoord): CellCoord => ({
        row: Math.min(Math.max(coord.row, 0), result.rows.length - 1),
        col: Math.min(Math.max(coord.col, 0), result.columnCount - 1),
      });
      const currentSelected = selected();
      if (currentSelected) selected.set(clamp(currentSelected));
      const currentEditing = editing();
      if (currentEditing) {
        if (currentEditing.row >= result.rows.length || currentEditing.col >= result.columnCount) {
          editing.set(null);
        }
      }
    });
  });

  const scrollRowIntoView = (row: number) => {
    if (!scrollEl || row <= 0) return;
    const bodyTop = (row - 1) * ROW_HEIGHT;
    const bodyBottom = bodyTop + ROW_HEIGHT;
    const visibleHeight = Math.max(scrollEl.clientHeight - ROW_HEIGHT, ROW_HEIGHT);
    if (bodyTop < scrollEl.scrollTop) {
      scrollEl.scrollTop = bodyTop;
      scrollTop.set(bodyTop);
    } else if (bodyBottom > scrollEl.scrollTop + visibleHeight) {
      const nextTop = bodyBottom - visibleHeight;
      scrollEl.scrollTop = nextTop;
      scrollTop.set(nextTop);
    }
  };

  const focusCell = (row: number, col: number) => {
    queueMicrotask(() => {
      const cell = scrollEl?.querySelector<HTMLElement>(`[data-table-cell="${row}:${col}"]`);
      cell?.focus();
    });
  };

  const selectCell = (row: number, col: number, focus = true) => {
    const table = untrack(parsed);
    if (!table.ok || table.rows.length === 0 || table.columnCount === 0) return;
    const nextRow = Math.min(Math.max(row, 0), table.rows.length - 1);
    const nextCol = Math.min(Math.max(col, 0), table.columnCount - 1);
    selected.set({ row: nextRow, col: nextCol });
    scrollRowIntoView(nextRow);
    if (focus) focusCell(nextRow, nextCol);
  };

  const stepCell = (row: number, col: number, deltaCol: number) => {
    const table = untrack(parsed);
    if (!table.ok || table.rows.length === 0 || table.columnCount === 0) return;
    let nextRow = row;
    let nextCol = col + deltaCol;
    if (nextCol >= table.columnCount) {
      if (nextRow + 1 < table.rows.length) {
        nextRow += 1;
        nextCol = 0;
      } else {
        nextCol = table.columnCount - 1;
      }
    } else if (nextCol < 0) {
      if (nextRow > 0) {
        nextRow -= 1;
        nextCol = table.columnCount - 1;
      } else {
        nextCol = 0;
      }
    }
    selectCell(nextRow, nextCol, true);
  };

  const startEdit = (row: number, col: number, initial?: string) => {
    if (!editable) return;
    const table = untrack(parsed);
    if (!table.ok) return;
    cancelling = false;
    selected.set({ row, col });
    draft.set(initial ?? table.rows[row]?.[col] ?? "");
    editing.set({ row, col });
  };

  const addRow = () => {
    commitEdit();
    const table = untrack(parsed);
    if (!table.ok) return;
    const current = untrack(selected);
    const at = current ? current.row + 1 : table.rows.length;
    applyEdit(insertTableRow(table, at));
    selectCell(at, current?.col ?? 0, true);
  };

  const addColumn = () => {
    commitEdit();
    const table = untrack(parsed);
    if (!table.ok) return;
    const current = untrack(selected);
    const at = current ? current.col + 1 : table.columnCount;
    applyEdit(insertTableColumn(table, at));
    selectCell(current?.row ?? 0, at, true);
  };

  const deleteSelectedRow = () => {
    commitEdit();
    const table = untrack(parsed);
    const current = untrack(selected);
    if (!table.ok || !current) return;
    applyEdit(removeTableRow(table, current.row));
    if (table.rows.length > 1) {
      selectCell(Math.min(current.row, table.rows.length - 2), current.col, true);
    }
  };

  const deleteSelectedColumn = () => {
    commitEdit();
    const table = untrack(parsed);
    const current = untrack(selected);
    if (!table.ok || !current) return;
    applyEdit(removeTableColumn(table, current.col));
    if (table.columnCount > 1) {
      selectCell(current.row, Math.min(current.col, table.columnCount - 2), true);
    }
  };

  const handleUndoRedo = (event: KeyboardEvent): boolean => {
    if (isComposingKey(event) || !editable) return false;
    const mod = onMac() ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    if (!mod || event.altKey) return false;
    const key = event.key.toLowerCase();
    if (key === "z" && !event.shiftKey) {
      event.preventDefault();
      undo();
      return true;
    }
    if ((key === "z" && event.shiftKey) || (!onMac() && key === "y")) {
      event.preventDefault();
      redo();
      return true;
    }
    return false;
  };

  const renderCell = (row: number, col: number, value: string, isHeader: boolean): Child => {
    const isSelected = () => sameCoord(selected(), { row, col });
    const isEditing = () => sameCoord(editing(), { row, col });
    const cellLabel = () =>
      text("panels.file.table.cellLabel", {
        column: columnLabel(col),
        row: row + 1,
      });

    const onCellKeyDown = (event: KeyboardEvent) => {
      if (isComposingKey(event)) return;
      if (handleUndoRedo(event)) return;
      if (event.key === "ArrowUp") {
        event.preventDefault();
        selectCell(row - 1, col);
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        selectCell(row + 1, col);
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        selectCell(row, col - 1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        selectCell(row, col + 1);
      } else if (event.key === "Tab") {
        event.preventDefault();
        stepCell(row, col, event.shiftKey ? -1 : 1);
      } else if (editable && (event.key === "Enter" || event.key === "F2")) {
        event.preventDefault();
        startEdit(row, col);
      } else if (editable && (event.key === "Backspace" || event.key === "Delete")) {
        event.preventDefault();
        const table = untrack(parsed);
        if (table.ok) applyEdit(updateTableCell(table, row, col, ""));
      } else if (
        editable &&
        event.key.length === 1 &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey
      ) {
        event.preventDefault();
        startEdit(row, col, event.key);
      }
    };

    const onEditorKeyDown = (event: KeyboardEvent, multiline: boolean) => {
      if (isComposingKey(event)) return;
      if (isSaveKey(event, onMac())) {
        // Commit the in-progress draft so the Pane's Mod+S handler saves it.
        commitEdit();
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        cancelling = true;
        editing.set(null);
        cancelling = false;
        focusCell(row, col);
      } else if (event.key === "Tab") {
        event.preventDefault();
        commitEdit();
        stepCell(row, col, event.shiftKey ? -1 : 1);
      } else if (event.key === "Enter" && !(multiline && event.shiftKey)) {
        event.preventDefault();
        commitEdit();
        selectCell(row + 1, col, true);
      }
    };

    const editorControl = () => {
      const multiline = untrack(draft).includes("\n");
      const focusEditor = (element: HTMLInputElement | HTMLTextAreaElement) => {
        queueMicrotask(() => {
          element.focus();
          const end = element.value.length;
          element.setSelectionRange(end, end);
        });
      };
      if (multiline) {
        return (
          <Textarea
            data-testid="table-cell-input"
            aria-label={cellLabel}
            class="h-20 rounded-none border-0 bg-surface px-2 py-1 text-ui shadow-none focus-visible:border-0 focus-visible:shadow-none"
            value={() => draft()}
            onInput={(event: Event) => draft.set((event.target as HTMLTextAreaElement).value)}
            onKeyDown={(event: KeyboardEvent) => onEditorKeyDown(event, true)}
            onBlur={commitEdit}
            ref={focusEditor}
          />
        );
      }
      return (
        <Input
          type="text"
          data-testid="table-cell-input"
          aria-label={cellLabel}
          class="h-full rounded-none border-0 bg-surface px-2 py-0 text-ui shadow-none focus-visible:border-0 focus-visible:shadow-none"
          value={() => draft()}
          onInput={(event: Event) => draft.set((event.target as HTMLInputElement).value)}
          onKeyDown={(event: KeyboardEvent) => onEditorKeyDown(event, false)}
          onBlur={commitEdit}
          ref={focusEditor}
        />
      );
    };

    const content = () =>
      isEditing() ? (
        untrack(editorControl)
      ) : (
        <StoaButton
          variant="ghost"
          size="sm"
          touch="reach"
          data-table-cell={`${row}:${col}`}
          aria-label={cellLabel}
          aria-pressed={() => String(isSelected())}
          class={cn(
            "h-full w-full justify-start rounded-none px-2 text-left text-ui focus-visible:shadow-none",
            isHeader ? "font-medium text-foreground" : "font-normal text-foreground",
          )}
          onClick={() => {
            if (editable && sameCoord(untrack(selected), { row, col })) {
              startEdit(row, col);
              return;
            }
            commitEdit();
            selected.set({ row, col });
          }}
          onDoubleClick={() => startEdit(row, col)}
          onKeyDown={onCellKeyDown}
        >
          <span class="min-w-0 truncate">
            {value.includes("\n") ? value.replaceAll(/\r?\n/g, " ↵ ") : value}
          </span>
        </StoaButton>
      );

    const cellClass = () =>
      cn(
        "h-8 min-w-[120px] max-w-[320px] border-r border-b border-border p-0 align-middle",
        isHeader ? "bg-surface-muted" : "bg-surface",
        isSelected() && "ring-2 ring-inset ring-ring",
      );

    return isHeader ? <th class={cellClass}>{content}</th> : <td class={cellClass}>{content}</td>;
  };

  const renderGrid = (): Child => {
    const tableState = computed(() => {
      const result = parsed();
      return result.ok ? result : null;
    });

    const visibleRange = computed(() => {
      const table = tableState();
      const bodyCount = Math.max(0, (table?.rows.length ?? 0) - 1);
      const top = scrollTop();
      const height = Math.max(viewportHeight(), ROW_HEIGHT * 10);
      const start = Math.max(0, Math.floor(top / ROW_HEIGHT) - OVERSCAN);
      const end = Math.min(bodyCount, Math.ceil((top + height) / ROW_HEIGHT) + OVERSCAN);
      return { start, end, bodyCount };
    });

    return (
      <div
        class="min-h-0 flex-1 overflow-auto bg-surface"
        data-testid="delimited-table-scroll"
        onScroll={(event: Event) => {
          const el = event.target as HTMLDivElement;
          scrollTop.set(el.scrollTop);
        }}
        ref={(el: HTMLDivElement) => {
          scrollEl = el;
          const measure = () => {
            if (el.clientHeight > 0) viewportHeight.set(el.clientHeight);
          };
          measure();
          if (typeof ResizeObserver !== "undefined") {
            const observer = new ResizeObserver(measure);
            observer.observe(el);
            onCleanup(() => observer.disconnect());
          }
          onCleanup(() => {
            if (scrollEl === el) scrollEl = null;
          });
        }}
      >
        <table
          aria-rowcount={() => tableState()?.rows.length ?? 0}
          aria-colcount={() => tableState()?.columnCount ?? 0}
          class="w-max min-w-full border-separate border-spacing-0 text-left"
        >
          <thead class="sticky top-0 z-10">
            {() => {
              const table = tableState();
              if (!table || table.rows.length === 0) return null;
              const headerRow = table.rows[0] ?? [];
              const colIndices = Array.from({ length: table.columnCount }, (_, index) => index);
              return untrack(() => (
                <tr aria-rowindex={1}>
                  <th class="sticky left-0 z-20 h-8 w-11 min-w-11 border-r border-b border-border bg-surface-muted px-2 text-right font-mono text-meta font-normal text-muted-foreground select-none">
                    1
                  </th>
                  {colIndices.map((col) => renderCell(0, col, headerRow[col] ?? "", true))}
                </tr>
              ));
            }}
          </thead>
          <tbody>
            {() => {
              const table = tableState();
              const { start, end, bodyCount } = visibleRange();
              if (!table || bodyCount === 0) return null;
              const colIndices = Array.from({ length: table.columnCount }, (_, index) => index);
              return untrack(() => {
                const topSpace = start * ROW_HEIGHT;
                const bottomSpace = (bodyCount - end) * ROW_HEIGHT;
                const rendered: Child[] = [];
                if (topSpace > 0) {
                  rendered.push(
                    <tr>
                      <td
                        colSpan={table.columnCount + 1}
                        class="p-0"
                        style={{ height: `${topSpace}px` }}
                      />
                    </tr>,
                  );
                }
                for (let bodyIndex = start; bodyIndex < end; bodyIndex++) {
                  const rowIndex = bodyIndex + 1;
                  const row = table.rows[rowIndex] ?? [];
                  rendered.push(
                    <tr aria-rowindex={rowIndex + 1} class="h-8">
                      <td class="sticky left-0 z-[1] h-8 w-11 min-w-11 border-r border-b border-border bg-surface-muted/70 px-2 text-right font-mono text-meta text-muted-foreground select-none">
                        {rowIndex + 1}
                      </td>
                      {colIndices.map((col) => renderCell(rowIndex, col, row[col] ?? "", false))}
                    </tr>,
                  );
                }
                if (bottomSpace > 0) {
                  rendered.push(
                    <tr>
                      <td
                        colSpan={table.columnCount + 1}
                        class="p-0"
                        style={{ height: `${bottomSpace}px` }}
                      />
                    </tr>,
                  );
                }
                return rendered;
              });
            }}
          </tbody>
        </table>
      </div>
    );
  };

  const viewMode = computed<"error" | "empty" | "grid">(() => {
    const result = parsed();
    if (!result.ok) return "error";
    return result.rows.length === 0 ? "empty" : "grid";
  });

  const summary = computed(() => {
    const result = parsed();
    if (!result.ok) return null;
    return text("panels.file.table.dimensions", {
      rows: result.rows.length,
      columns: result.columnCount,
    });
  });

  return (
    <div class="flex min-h-0 flex-1 flex-col bg-surface" data-testid="delimited-table-panel">
      {() => {
        const mode = viewMode();
        if (mode === "error") {
          return (
            <div
              data-testid="table-parse-error"
              class="grid flex-1 place-content-center justify-items-center gap-3 p-4"
            >
              <AlertTriangle size={ICON_SIZE.md} class="text-warning" />
              <p class="text-center text-ui text-foreground">
                {text("panels.file.table.parseErrorTitle")}
              </p>
              <p class="text-center text-meta text-muted-foreground">
                {() => {
                  const result = parsed();
                  return result.ok
                    ? ""
                    : text(`panels.file.table.parseError.${result.reason}`, {
                        line: result.line,
                        column: result.column,
                      });
                }}
              </p>
              <Button variant="outline" onPress={props.openSource}>
                {text("panels.file.table.openSource")}
              </Button>
            </div>
          );
        }
        return untrack(() => (
          <>
            <div
              data-testid="delimited-table-actions"
              class="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-surface-muted/50 px-3 py-2"
            >
              {editable ? (
                <>
                  <Button
                    size="sm"
                    variant="outline"
                    leftIcon={(size) => <Plus size={size} color="currentColor" />}
                    onPress={addRow}
                  >
                    {text("panels.file.table.addRow")}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    leftIcon={(size) => <Plus size={size} color="currentColor" />}
                    onPress={addColumn}
                  >
                    {text("panels.file.table.addColumn")}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={() => selected() === null}
                    leftIcon={(size) => <Trash2 size={size} color="currentColor" />}
                    onPress={deleteSelectedRow}
                  >
                    {text("panels.file.table.deleteRow")}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={() => selected() === null}
                    leftIcon={(size) => <Trash2 size={size} color="currentColor" />}
                    onPress={deleteSelectedColumn}
                  >
                    {text("panels.file.table.deleteColumn")}
                  </Button>
                </>
              ) : (
                <span class="text-meta text-muted-foreground">
                  {text("panels.file.table.readOnly")}
                </span>
              )}
              <span class="ml-auto text-meta text-muted-foreground">{summary}</span>
            </div>
            {mode === "empty" ? (
              <div
                data-testid="table-empty"
                class="grid flex-1 place-content-center justify-items-center gap-3 p-4"
              >
                <p class="text-center text-ui text-muted-foreground">
                  {text("panels.file.table.empty")}
                </p>
                {editable ? (
                  <Button
                    variant="outline"
                    leftIcon={(size) => <Plus size={size} color="currentColor" />}
                    onPress={addRow}
                  >
                    {text("panels.file.table.addRow")}
                  </Button>
                ) : null}
              </div>
            ) : (
              renderGrid()
            )}
          </>
        ));
      }}
    </div>
  );
}
