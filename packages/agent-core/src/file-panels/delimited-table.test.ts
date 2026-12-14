import {
  columnLabel,
  delimiterForExtension,
  insertTableColumn,
  insertTableRow,
  parseDelimitedTable,
  removeTableColumn,
  removeTableRow,
  serializeDelimitedTable,
  updateTableCell,
} from "@stoa/agent-core/delimited-table";
import { describe, expect, test } from "vitest";

describe("delimiterForExtension and columnLabel", () => {
  test("recognizes csv and tsv case-insensitively", () => {
    expect(delimiterForExtension("csv")).toBe(",");
    expect(delimiterForExtension("CSV")).toBe(",");
    expect(delimiterForExtension("tsv")).toBe("\t");
    expect(delimiterForExtension("md")).toBeNull();
  });

  test("formats spreadsheet column letters", () => {
    expect(columnLabel(0)).toBe("A");
    expect(columnLabel(25)).toBe("Z");
    expect(columnLabel(26)).toBe("AA");
    expect(columnLabel(27)).toBe("AB");
  });
});

describe("parseDelimitedTable", () => {
  test("parses empty text", () => {
    expect(parseDelimitedTable("", ",")).toEqual({
      ok: true,
      delimiter: ",",
      lineBreak: "\n",
      trailingNewline: false,
      columnCount: 0,
      rows: [],
    });
  });

  test("parses RFC 4180 quotes, escaped quotes, embedded newlines, CRLF and trailing empty cell", () => {
    const csv = 'name,note,empty\r\n"Kim, ""J""","line1\r\nline2",\r\n';
    const parsed = parseDelimitedTable(csv, ",");
    expect(parsed).toEqual({
      ok: true,
      delimiter: ",",
      lineBreak: "\r\n",
      trailingNewline: true,
      columnCount: 3,
      rows: [
        ["name", "note", "empty"],
        ['Kim, "J"', "line1\r\nline2", ""],
      ],
    });
    if (parsed.ok) {
      expect(serializeDelimitedTable(parsed.rows, parsed)).toBe(csv);
    }
  });

  test("parses TSV including unquoted quotes and tabs inside quoted fields", () => {
    const tsv = 'item\tdesc\n12" monitor\t"a\tb"\n';
    const parsed = parseDelimitedTable(tsv, "\t");
    expect(parsed).toEqual({
      ok: true,
      delimiter: "\t",
      lineBreak: "\n",
      trailingNewline: true,
      columnCount: 2,
      rows: [
        ["item", "desc"],
        ['12" monitor', "a\tb"],
      ],
    });
  });

  test("preserves trailing delimiter at EOF as an empty cell", () => {
    const parsed = parseDelimitedTable("a,b,", ",");
    expect(parsed).toMatchObject({ ok: true, rows: [["a", "b", ""]], trailingNewline: false });
  });

  test("reports malformed quotes with 1-based line and column", () => {
    expect(parseDelimitedTable('a,b\n"unclosed,2', ",")).toEqual({
      ok: false,
      line: 2,
      column: 1,
      reason: "unclosedQuote",
    });
    expect(parseDelimitedTable('a,"bad"x', ",")).toEqual({
      ok: false,
      line: 1,
      column: 8,
      reason: "unexpectedQuote",
    });
    expect(parseDelimitedTable('a,bad"quote', ",")).toEqual({
      ok: false,
      line: 1,
      column: 6,
      reason: "unexpectedQuote",
    });
  });
});

describe("table mutations", () => {
  test("updates cells, quoting special characters and padding ragged rows", () => {
    const parsed = parseDelimitedTable("a,b\n1\n", ",");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(updateTableCell(parsed, 1, 1, 'hello, "world"')).toBe('a,b\n1,"hello, ""world"""\n');
  });

  test("inserts and removes rows and columns cleanly", () => {
    const parsed = parseDelimitedTable("h1,h2\nv1,v2\n", ",");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(insertTableRow(parsed, 2)).toBe("h1,h2\nv1,v2\n,\n");
    expect(removeTableRow(parsed, 1)).toBe("h1,h2\n");
    expect(insertTableColumn(parsed, 1)).toBe("h1,,h2\nv1,,v2\n");
    expect(removeTableColumn(parsed, 0)).toBe("h2\nv2\n");
    const single = parseDelimitedTable("only\n", ",");
    if (single.ok) expect(removeTableColumn(single, 0)).toBe("");
  });
});
