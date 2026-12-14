import { compareRanks, type Rank, rankFields } from "./text-search";

/** A choice in one of the Pane's lists. `kind` gives it a folder or file icon. */
export interface ComboboxOption {
  id: string;
  label: string;
  description?: string;
  kind?: "directory" | "file";
}

/** Matches in the description come after every match in a name. */
const DESCRIPTION_PENALTY = 99;

function score(option: ComboboxOption, query: string): Rank | null {
  const named = rankFields(query, [option.label, option.id]);
  if (named) return named;
  const described = rankFields(query, [option.description ?? ""]);
  return described && { ...described, how: described.how + DESCRIPTION_PENALTY };
}

/**
 * The options that match `query`, best first: a match in the label or id before one in the
 * description, then by how well and how early it matches, then by label. An empty query keeps every
 * option in its order.
 */
export function searchComboboxOptions(
  options: readonly ComboboxOption[],
  query: string,
): readonly ComboboxOption[] {
  const wanted = query.trim().toLowerCase();
  if (!wanted) return options;
  return options
    .flatMap((option) => {
      const found = score(option, wanted);
      return found ? [{ option, found }] : [];
    })
    .sort((a, b) => compareRanks(a.found, b.found) || a.option.label.localeCompare(b.option.label))
    .map(({ option }) => option);
}
