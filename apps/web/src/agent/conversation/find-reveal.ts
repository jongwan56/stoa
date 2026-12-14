/**
 * Showing find's match in the conversation. The message is first made part of the list (its turn
 * opened, or the held rows above shown), brought to the top, and once its rows are drawn and done
 * loading, the match is picked among the message's matches, highlighted, and given to the list to
 * keep in view under the find bar while rows around it settle. It gives up after five seconds.
 */
import type { DrawnMatch } from "@stoa/agent-core/conversation-search";
import {
  findMessageMatches,
  findMessageRows,
  findRenderedMatches,
} from "@stoa/agent-core/dom-search-ranges";
import type { ConversationList } from "@stoa/agent-core/stream-viewport";

const GIVE_UP_MS = 5000;
/** Room kept between the find bar and the match it shows. */
const BELOW_BAR = 8;

export interface FindReveal {
  /** Shows match `occurrence` (the last if negative) of `query` in message `messageId`. */
  reveal(
    messageId: string,
    query: string,
    occurrence: number,
    signal: AbortSignal,
  ): Promise<DrawnMatch>;
  clear(): void;
}

/** Waits for the next frame; a find that moved on in the meantime rejects instead. */
function nextFrame(signal: AbortSignal): Promise<void> {
  const cancelled = () => new Error("Search cancelled");
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(cancelled());
    const frame = requestAnimationFrame(() => {
      signal.removeEventListener("abort", quit);
      resolve();
    });
    function quit() {
      cancelAnimationFrame(frame);
      reject(cancelled());
    }
    signal.addEventListener("abort", quit, { once: true });
  });
}

export function createFindReveal(conversation: {
  /** The conversation's element, which holds its rows and the find bar. */
  root(): HTMLElement | null;
  list(): ConversationList | null;
  isMessageShown(messageId: string): boolean;
  showHeld(messageId: string): boolean;
  highlight: string;
}): FindReveal {
  const mark = (range: Range) => {
    if (typeof Highlight === "undefined") return;
    globalThis.CSS?.highlights?.set(conversation.highlight, new Highlight(range));
  };
  const rowOf = (range: Range) =>
    range.startContainer.parentElement?.closest<HTMLElement>("[data-history-row-id]") ?? null;
  const barHeight = (root: HTMLElement) => {
    const bar = root.querySelector<HTMLElement>('[data-chat-find-widget="true"]');
    return bar ? bar.getBoundingClientRect().height + BELOW_BAR : 0;
  };

  /** Brings message `messageId` into the list and waits until its rows are drawn and loaded. */
  async function drawn(messageId: string, signal: AbortSignal) {
    const until = performance.now() + GIVE_UP_MS;
    let asked = false;
    for (;;) {
      await nextFrame(signal);
      if (performance.now() >= until) throw new Error("Could not reveal this match; retry");
      if (!conversation.isMessageShown(messageId)) {
        conversation.showHeld(messageId);
        continue;
      }
      if (!asked) {
        asked = true;
        conversation.list()?.showMessage(messageId);
      }
      const rows = findMessageRows(conversation.root(), messageId);
      const painted = rows.some((row) => row.getBoundingClientRect().height > 0);
      if (painted && !rows.some((row) => row.querySelector('[aria-busy="true"]'))) return;
    }
  }

  return {
    clear() {
      globalThis.CSS?.highlights?.delete(conversation.highlight);
    },
    async reveal(messageId, query, occurrence, signal) {
      await drawn(messageId, signal);
      const matches = findMessageMatches(conversation.root(), messageId, query);
      if (matches.length === 0) return { occurrence: 0, count: 0 };
      const index = occurrence < 0 ? matches.length - 1 : Math.min(occurrence, matches.length - 1);
      const match = matches[index] as Range;
      // The row may be drawn again; the match is found anew in it by its place among the row's.
      const row = rowOf(match);
      const inRow = matches.slice(0, index).filter((earlier) => rowOf(earlier) === row).length;
      mark(match);
      conversation.list()?.showMessage(messageId, {
        signal,
        top() {
          const pane = conversation.root();
          if (signal.aborted || !row || !pane?.contains(row)) return null;
          const shown = findRenderedMatches(row, query)[inRow];
          if (shown === undefined) return null;
          mark(shown);
          return shown.getBoundingClientRect().top - barHeight(pane);
        },
      });
      return { occurrence: index, count: matches.length };
    },
  };
}
