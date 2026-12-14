/**
 * The rows the sidebar search and the recently closed list share: an item's icon, its name over
 * where it is, and, when a search found it by something else, the text it was found in.
 */
import type { Child, MaybeAccessor } from "@stoa/view";
import { read } from "@stoa/view";
import { Button } from "@/ui/button";
import { Hint } from "@/ui/hint";
import { cn } from "../lib/utils";
import {
  excerpt,
  type SearchEntry,
  type SearchHit,
  type SearchRole,
  type TextRange,
} from "../search/text-search";

/** A text with the stretches a search found in it. */
export interface MarkedText {
  text: string;
  ranges: readonly TextRange[];
}

/** `text` with its found stretches on the pressed fill, quiet in both themes. */
export function Marked(props: { value: MaybeAccessor<MarkedText> }): Child {
  return () => {
    const { text, ranges } = read(props.value);
    if (ranges.length === 0) return text;
    const parts: Child[] = [];
    let at = 0;
    for (const range of ranges) {
      if (range.start > at) parts.push(text.slice(at, range.start));
      parts.push(
        <mark class="bg-interactive-pressed text-foreground">
          {text.slice(range.start, range.end)}
        </mark>,
      );
      at = range.end;
    }
    if (at < text.length) parts.push(text.slice(at));
    return parts;
  };
}

/** What a row shows of an entry: its title, its place and the text a search found it in. */
export interface RowTexts {
  title: MarkedText;
  place: MarkedText | null;
  evidence: (MarkedText & { role: SearchRole }) | null;
}

/** The texts of an entry's row, marked where `hit` found the query; unmarked without a hit. */
export function rowTexts<T>(entry: SearchEntry<T>, hit?: SearchHit<T>): RowTexts {
  const marked = (index: number): MarkedText => ({
    text: entry.fields[index]?.text ?? "",
    ranges: hit?.ranges[index] ?? [],
  });
  const place = entry.fields.findIndex((field) => field.role === "place");
  const shown = hit?.evidence ?? null;
  const field = shown === null ? undefined : entry.fields[shown];
  return {
    title: marked(0),
    place: place < 0 ? null : marked(place),
    evidence: field
      ? { role: field.role, ...excerpt(field.text, hit?.ranges[shown ?? 0] ?? []) }
      : null,
  };
}

/** One listed item: pressing the row opens it. */
export function SearchRow(props: {
  icon: Child;
  texts: MaybeAccessor<RowTexts>;
  /** What sits at the row's end, such as the time an item was closed. */
  trailing?: Child;
  label: MaybeAccessor<string>;
  current?: MaybeAccessor<boolean>;
  disabled?: MaybeAccessor<boolean>;
  onPress: () => void;
}): Child {
  const texts = () => read(props.texts);
  return (
    <li>
      <Button
        variant="ghost"
        data-search-row=""
        class={() =>
          cn(
            "group/row h-auto min-h-11 w-full min-w-0 justify-start gap-3 rounded-lg px-2 py-2 text-left font-normal focus-visible:shadow-focus-inset",
            read(props.current ?? false) && "bg-interactive-selected",
          )
        }
        aria-label={props.label}
        aria-current={() => (read(props.current ?? false) ? "true" : undefined)}
        disabled={props.disabled}
        onKeyDown={searchKey}
        onClick={props.onPress}
      >
        <span class="grid h-[1lh] w-5 shrink-0 place-items-center self-start text-muted-foreground">
          {props.icon}
        </span>
        <span class="grid min-w-0 flex-1">
          <Hint text={() => texts().title.text}>
            {(hint) => (
              <span class="truncate font-medium text-foreground" ref={hint.ref}>
                <Marked value={() => texts().title} />
              </span>
            )}
          </Hint>
          {() =>
            texts().place ? (
              <span class="truncate text-caption text-muted-foreground">
                <Marked value={() => texts().place ?? { text: "", ranges: [] }} />
              </span>
            ) : null
          }
          {() =>
            texts().evidence ? (
              <span
                data-search-evidence={texts().evidence?.role}
                class="line-clamp-2 break-words whitespace-normal text-caption text-muted-foreground"
              >
                <Marked value={() => texts().evidence ?? { text: "", ranges: [] }} />
              </span>
            ) : null
          }
        </span>
        {props.trailing}
      </Button>
    </li>
  );
}

/**
 * Arrow keys in a search field and its rows, inside the element marked `data-search-scope`: Down
 * from the field goes to the first row, the arrows move between rows, and Up from the first row
 * returns to the field. Enter in the field presses the first row.
 */
export function searchKey(event: KeyboardEvent) {
  if (event.isComposing || event.altKey || event.metaKey || event.ctrlKey) return;
  const target = event.currentTarget as HTMLElement | null;
  const root = target?.closest<HTMLElement>("[data-search-scope]");
  if (!target || !root) return;
  const field = root.querySelector<HTMLInputElement>("[data-search-field]");
  const rows = [...root.querySelectorAll<HTMLButtonElement>("[data-search-row]:not(:disabled)")];
  const at = rows.indexOf(target as HTMLButtonElement);
  const inField = target === field;
  if (!inField && at < 0) return;
  let next: HTMLElement | null | undefined;
  if (event.key === "ArrowDown") next = rows[inField ? 0 : at + 1];
  else if (event.key === "ArrowUp") next = inField ? null : at === 0 ? field : rows[at - 1];
  else if (event.key === "Enter" && inField) {
    const [first] = rows;
    if (!first) return;
    event.preventDefault();
    first.click();
    return;
  } else return;
  if (!next) return;
  event.preventDefault();
  next.focus();
  next.scrollIntoView?.({ block: "nearest" });
}
