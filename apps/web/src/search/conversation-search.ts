import { type Accessor, effect, onCleanup, signal, untrack } from "@stoa/view";
import { text } from "@/i18n/text";

/** How long a search field rests before the Hosts are asked about the conversations. */
const DELAY_MS = 200;

/** Stretches of conversation the Hosts found a query's words in, by the ID of what holds them. */
export type ConversationExcerpts = ReadonlyMap<string, readonly string[]>;

/**
 * What agent conversations hold of the query, as `ask` gets it from the Hosts. The Hosts are asked
 * once the field rests, one query at a time, and the last answer stays while the next is on its
 * way: the search itself decides what still matches. A failed request leaves the last answer.
 */
export function conversationSearch(
  query: Accessor<string>,
  ask: (query: string) => Promise<Iterable<readonly [string, readonly string[]]>>,
  enabled: Accessor<boolean> = () => true,
): Accessor<ConversationExcerpts> {
  const found = signal<ConversationExcerpts>(new Map());
  let asking = false;
  let stale = false;
  let stopped = false;
  const run = async () => {
    if (asking) {
      stale = true;
      return;
    }
    asking = true;
    const answer = await ask(untrack(query).trim()).catch(() => null);
    asking = false;
    if (stopped) return;
    if (answer) found.set(new Map(answer));
    if (stale) {
      stale = false;
      void run();
    }
  };
  effect(() => {
    if (!query().trim() || !enabled()) return;
    const timer = setTimeout(() => void run(), DELAY_MS);
    onCleanup(() => clearTimeout(timer));
  });
  onCleanup(() => {
    stopped = true;
  });
  return found;
}

/** The heading over the results that hold only some of the query's words. */
export const PARTIAL_MATCHES = text("general.search.partialMatches");
