import { searchComboboxOptions } from "@stoa/agent-core/combobox-search";
import { expect, test } from "vitest";

const MODES = [
  { id: "default", label: "Always ask", description: "Asks before every tool" },
  { id: "acceptEdits", label: "Accept edits", description: "Edits files without asking" },
  { id: "plan", label: "Plan", description: "Plans without editing" },
  { id: "bypassPermissions", label: "Full access", description: "Runs every tool" },
];

const ids = (query: string) => searchComboboxOptions(MODES, query).map((option) => option.id);

test("an empty or blank query keeps every option in its order", () => {
  expect(searchComboboxOptions(MODES, "")).toBe(MODES);
  expect(ids("   ")).toEqual(["default", "acceptEdits", "plan", "bypassPermissions"]);
});

test("a query matches labels and ids regardless of case and leaves the rest out", () => {
  expect(ids("PLAN")).toEqual(["plan"]);
  expect(ids("bypass")).toEqual(["bypassPermissions"]);
  expect(ids("zzz")).toEqual([]);
});

test("a match in a name comes before a match in a description, however good", () => {
  // "edit" names Accept edits; Plan only mentions editing in its description.
  expect(ids("edit")).toEqual(["acceptEdits", "plan"]);
});

test("equally good matches are ordered by label", () => {
  const options = [
    { id: "b", label: "Beta model" },
    { id: "a", label: "Acme model" },
  ];
  expect(searchComboboxOptions(options, "model").map((option) => option.id)).toEqual(["a", "b"]);
});
