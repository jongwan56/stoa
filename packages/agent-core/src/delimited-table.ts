/**
 * RFC 4180 CSV and TSV parsing, serialization and structural edits for the file Pane's table view.
 */

export type Delimiter = "," | "\t";
export type TableLineBreak = "\n" | "\r\n" | "\r";

export interface DelimitedTable {
  ok: true;
  delimiter: Delimiter;
  lineBreak: TableLineBreak;
  trailingNewline: boolean;
  /** Maximum column count across all rows (0 when `rows` is empty). */
  columnCount: number;
  rows: string[][];
}

export interface DelimitedTableError {
  ok: false;
  line: number;
  column: number;
  reason: "unclosedQuote" | "unexpectedQuote";
}

export type ParsedDelimitedTable = DelimitedTable | DelimitedTableError;

const DELIMITERS: Record<string, Delimiter> = {
  csv: ",",
  tsv: "\t",
};

/** The field delimiter for `extension` (lower-case, without dot), or null when not a table file. */
export function delimiterForExtension(extension: string): Delimiter | null {
  return DELIMITERS[extension.toLowerCase()] ?? null;
}

/** Spreadsheet-style column letter (`0 -> "A"`, `26 -> "AA"`). */
export function columnLabel(index: number): string {
  let n = index + 1;
  let label = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    label = String.fromCharCode(65 + rem) + label;
    n = Math.floor((n - 1) / 26);
  }
  return label;
}

function detectLineBreak(text: string): TableLineBreak {
  const match = /\r\n|\r|\n/.exec(text);
  return (match?.[0] as TableLineBreak | undefined) ?? "\n";
}

/**
 * Parses CSV or TSV text into rows of cells. Reports malformed quotes (unclosed quotes or stray
 * characters after a closing quote) with 1-based line and column instead of silently corrupting.
 */
export function parseDelimitedTable(text: string, delimiter: Delimiter): ParsedDelimitedTable {
  const lineBreak = detectLineBreak(text);
  if (text.length === 0) {
    return { ok: true, delimiter, lineBreak, trailingNewline: false, columnCount: 0, rows: [] };
  }

  const rows: string[][] = [];
  let row: string[] = [];
  let i = 0;
  let line = 1;
  let column = 1;
  let trailingNewline = false;
  const len = text.length;

  const advanceNewline = () => {
    if (text[i] === "\r" && text[i + 1] === "\n") {
      i += 2;
    } else {
      i += 1;
    }
    line += 1;
    column = 1;
  };

  while (i < len) {
    let cell = "";
    if (text[i] === '"') {
      const startLine = line;
      const startColumn = column;
      i += 1;
      column += 1;
      let closed = false;
      while (i < len) {
        const ch = text[i];
        if (ch === '"') {
          if (text[i + 1] === '"') {
            cell += '"';
            i += 2;
            column += 2;
          } else {
            i += 1;
            column += 1;
            closed = true;
            break;
          }
        } else if (ch === "\r" || ch === "\n") {
          const nl = ch === "\r" && text[i + 1] === "\n" ? "\r\n" : ch;
          cell += nl;
          advanceNewline();
        } else {
          cell += ch;
          i += 1;
          column += 1;
        }
      }
      if (!closed) {
        return { ok: false, line: startLine, column: startColumn, reason: "unclosedQuote" };
      }
      if (i < len && text[i] !== delimiter && text[i] !== "\r" && text[i] !== "\n") {
        return { ok: false, line, column, reason: "unexpectedQuote" };
      }
    } else {
      const start = i;
      while (i < len) {
        const ch = text[i];
        if (ch === delimiter || ch === "\r" || ch === "\n") break;
        if (ch === '"' && delimiter === ",") {
          return { ok: false, line, column, reason: "unexpectedQuote" };
        }
        i += 1;
        column += 1;
      }
      cell = text.slice(start, i);
    }

    row.push(cell);

    if (i < len && text[i] === delimiter) {
      i += 1;
      column += 1;
      if (i === len) {
        // Trailing delimiter ends the row with an empty cell.
        row.push("");
        rows.push(row);
        row = [];
      }
    } else if (i < len && (text[i] === "\r" || text[i] === "\n")) {
      rows.push(row);
      row = [];
      advanceNewline();
      if (i === len) {
        trailingNewline = true;
      }
    } else {
      rows.push(row);
      row = [];
    }
  }

  let columnCount = 0;
  for (const r of rows) {
    if (r.length > columnCount) columnCount = r.length;
  }
  return { ok: true, delimiter, lineBreak, trailingNewline, columnCount, rows };
}

function serializeCell(value: string, delimiter: Delimiter): string {
  if (
    value.includes(delimiter) ||
    value.includes('"') ||
    value.includes("\n") ||
    value.includes("\r")
  ) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

/** Serializes rows back to CSV or TSV, preserving delimiter, line break and trailing newline. */
export function serializeDelimitedTable(
  rows: readonly (readonly string[])[],
  options: Pick<DelimitedTable, "delimiter" | "lineBreak" | "trailingNewline">,
): string {
  if (rows.length === 0) return "";
  const body = rows
    .map((row) => row.map((cell) => serializeCell(cell, options.delimiter)).join(options.delimiter))
    .join(options.lineBreak);
  return options.trailingNewline ? body + options.lineBreak : body;
}

function paddedRows(rows: readonly (readonly string[])[], columnCount: number): string[][] {
  return rows.map((row) => {
    if (row.length === columnCount) return [...row];
    const next = row.slice(0, columnCount);
    while (next.length < columnCount) next.push("");
    return next;
  });
}

/** Updates one cell and returns the serialized table text. */
export function updateTableCell(
  table: DelimitedTable,
  rowIndex: number,
  colIndex: number,
  value: string,
): string {
  const cols = Math.max(table.columnCount, colIndex + 1);
  const rows = paddedRows(table.rows, cols);
  const target = rows[rowIndex];
  if (!target) return serializeDelimitedTable(table.rows, table);
  target[colIndex] = value;
  return serializeDelimitedTable(rows, table);
}

/** Inserts an empty row at `atIndex` (clamped to `[0, rows.length]`) and returns serialized text. */
export function insertTableRow(table: DelimitedTable, atIndex: number): string {
  const cols = Math.max(1, table.columnCount);
  const rows = paddedRows(table.rows, cols);
  const index = Math.min(Math.max(atIndex, 0), rows.length);
  rows.splice(
    index,
    0,
    Array.from({ length: cols }, () => ""),
  );
  return serializeDelimitedTable(rows, table);
}

/** Removes the row at `rowIndex` and returns serialized text. */
export function removeTableRow(table: DelimitedTable, rowIndex: number): string {
  if (rowIndex < 0 || rowIndex >= table.rows.length) {
    return serializeDelimitedTable(table.rows, table);
  }
  const rows = paddedRows(table.rows, table.columnCount);
  rows.splice(rowIndex, 1);
  return serializeDelimitedTable(rows, table);
}

/** Inserts an empty column at `atIndex` (creating a 1×1 table when empty) and returns serialized text. */
export function insertTableColumn(table: DelimitedTable, atIndex: number): string {
  if (table.rows.length === 0) {
    return serializeDelimitedTable([[""]], table);
  }
  const rows = paddedRows(table.rows, table.columnCount);
  const index = Math.min(Math.max(atIndex, 0), table.columnCount);
  for (const row of rows) row.splice(index, 0, "");
  return serializeDelimitedTable(rows, table);
}

/** Removes the column at `colIndex` from every row and returns serialized text. */
export function removeTableColumn(table: DelimitedTable, colIndex: number): string {
  if (colIndex < 0 || colIndex >= table.columnCount) {
    return serializeDelimitedTable(table.rows, table);
  }
  if (table.columnCount <= 1) return "";
  const rows = paddedRows(table.rows, table.columnCount);
  for (const row of rows) row.splice(colIndex, 1);
  return serializeDelimitedTable(rows, table);
}
