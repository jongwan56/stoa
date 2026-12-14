/**
 * Moving through the Composer's suggestions with the keyboard. The list is drawn above the field,
 * so it is shown in reverse rank: the best match sits last, next to the cursor, and is where the
 * choice starts.
 */
import { stepIndex } from "@stoa/agent-core/components/ui/combobox-keyboard";
import { type Accessor, computed, signal, untrack } from "@stoa/view/reactive";

/** `ranked` (best first) in the order the list draws it: reversed, so the best is last. */
export function inDrawnOrder<Item>(ranked: readonly Item[]): Item[] {
  return [...ranked].reverse();
}

/** Where the choice starts in a drawn list of `count`: on the best match, or nowhere when empty. */
export function bestMatchIndex(count: number): number {
  return count > 0 ? count - 1 : -1;
}

interface Key {
  key: string;
  preventDefault(): void;
}

/**
 * The keyboard's choice in a list drawn above the field. Up and Down move it (wrapping), Enter and
 * Tab take it, and Escape calls `escape` when there is one. A new query, or the list showing or
 * hiding, puts the choice back on the best match. Each handler returns whether it used the key.
 */
export function suggestionCursor<Item, K extends Key = Key>(input: {
  visible: Accessor<boolean>;
  options: Accessor<readonly Item[]>;
  query: Accessor<string>;
  choose(item: Item, key: K): void;
  escape: Accessor<(() => void) | undefined>;
}) {
  const search = computed(() => `${input.visible() ? 1 : 0}${input.query()}`);
  const moved = signal<{ search: string; index: number } | null>(null);
  const count = () => (input.visible() ? input.options().length : 0);
  const selectedIndex = computed(() => {
    const total = count();
    const choice = moved();
    if (choice && choice.search === search() && choice.index >= 0 && choice.index < total)
      return choice.index;
    return bestMatchIndex(total);
  });

  function keyPress(event: K): boolean {
    return untrack(() => {
      if (count() === 0) return false;
      switch (event.key) {
        case "ArrowUp":
        case "ArrowDown":
          event.preventDefault();
          moved.set({
            search: search(),
            index: stepIndex(selectedIndex(), count(), event.key === "ArrowUp" ? -1 : 1),
          });
          return true;
        case "Enter":
        case "Tab": {
          event.preventDefault();
          const item = input.options()[selectedIndex()];
          if (item !== undefined) input.choose(item, event);
          return true;
        }
        case "Escape": {
          const close = input.escape();
          if (!close) return false;
          event.preventDefault();
          close();
          return true;
        }
        default:
          return false;
      }
    });
  }

  return { selectedIndex, keyPress };
}
