/**
 * Which long sent messages a reader opened past their preview, for one agent's conversation. It
 * outlives the message rows, so a row drawn again (scrolled away and back, or redrawn with its
 * page) opens as the reader left it. Each message's state is a signal of its own, so opening one
 * redraws only that row.
 */
import { type Signal, signal, untrack } from "@stoa/view/reactive";

export interface MessageFolds {
  /** Whether the message is open, read reactively. */
  isOpen(id: string): boolean;
  toggle(id: string): void;
}

export function createMessageFolds(): MessageFolds {
  const rows = new Map<string, Signal<boolean>>();
  const state = (id: string) => {
    let open = rows.get(id);
    if (!open) {
      open = signal(false);
      rows.set(id, open);
    }
    return open;
  };
  return {
    isOpen: (id) => state(id)(),
    toggle(id) {
      const open = state(id);
      open.set(!untrack(open));
    },
  };
}
