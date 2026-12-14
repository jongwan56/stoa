/**
 * Find in a conversation. The Host searches the whole conversation and names the messages that
 * hold the query, by their place in its history and, when it can, how many times. Find visits them
 * in order: a message the Pane does not hold is loaded first, then the conversation shows it and
 * counts the matches it draws, and next and previous step through those before going on to the
 * message beside it. A message whose match is only in its Markdown source draws none and is passed
 * over. The position shown is across the whole conversation, with the Host's counts standing in for
 * the messages not drawn yet.
 */
import type { TimelineSearchResult } from "@stoa/agent-core/client";
import type { StreamItem } from "@stoa/agent-core/transcript";
import { type Accessor, signal } from "@stoa/view/reactive";

/** How long typing pauses before the Host is asked. */
const TYPING_PAUSE_MS = 120;
/** How long a loaded message may take to arrive among the Pane's rows. */
const ARRIVAL_MS = 5000;

/**
 * Why a find stopped, naming its `paneFind.<reason>Failure` text: the Host could not be reached,
 * the conversation's history was replaced under the result, or a found message was never drawn.
 */
export type FindFailure = "connection" | "historyChanged" | "reveal";

/** A match the conversation drew: which of its message's drawn matches, out of how many. */
export interface DrawnMatch {
  occurrence: number;
  count: number;
}

/** What find asks of the Pane. */
export interface ConversationFindHost {
  /** One page of the Host's search, from `cursor` on. */
  search(query: string, cursor?: number): Promise<TimelineSearchResult>;
  /** Brings the part of history `epoch` around `seq` into the Pane. */
  load(epoch: string, seq: number): Promise<unknown>;
  /** Shows and highlights match `occurrence` (the last if negative) of message `messageId`. */
  reveal(
    messageId: string,
    query: string,
    occurrence: number,
    signal: AbortSignal,
  ): Promise<DrawnMatch>;
  /** Takes the highlight away. */
  clear(): void;
}

export interface FindState {
  open: boolean;
  query: string;
  /**
   * `idle` without a query or while closed, `searching` while the Host is asked, `moving` while a
   * match is brought into view, `settled` on a match or on none, `failed` after a failure.
   */
  status: "idle" | "searching" | "moving" | "settled" | "failed";
  /** The row of the message being shown. */
  selected: string | null;
  /** The shown match's place across the conversation, from 0, and how many matches there are. */
  occurrence: number;
  count: number;
  failure: FindFailure | null;
}

export interface ConversationFind {
  state: Accessor<FindState>;
  open(): void;
  close(): void;
  /** Looks for `query` once typing pauses; a blank one clears the result. */
  search(query: string): void;
  retry(): void;
  next(): void;
  previous(): void;
  /** Tells find what the Pane holds now: the history's epoch and the conversation's rows. */
  history(epoch: string | null, rows: StreamItem[]): void;
}

/** A row of the Pane's conversation: its id, its place in history, and the last place before it. */
interface Row {
  id: string;
  seq: number;
  after: number;
}

/** A message the Host found; once found among the Pane's rows, the row showing it. */
interface Hit {
  role: "user" | "assistant";
  seq: number;
  /** The Host's count until the message is drawn, then the count it drew. */
  count: number;
  row?: Row;
}

/** A search's answer and where find stands in it. */
interface Result {
  query: string;
  epoch: string | null;
  hits: Hit[];
  /** The hit being shown, and the drawn match it shows. */
  at: number;
  drawn: DrawnMatch;
}

/** Ends a find with the reason it gives. */
class Stopped extends Error {
  constructor(readonly reason: FindFailure) {
    super(reason);
  }
}

/** Runs a call of the Host or the conversation; a failure of it stops find for `reason`. */
async function attempt<T>(signal: AbortSignal, reason: FindFailure, call: () => Promise<T>) {
  signal.throwIfAborted();
  let value: T;
  try {
    value = await call();
  } catch {
    throw new Stopped(reason);
  }
  signal.throwIfAborted();
  return value;
}

/**
 * The row showing `hit` among `rows`: the first row of its role at or after its place and before
 * the next prompt. `exact` wants the row at its very place; otherwise a row that merged it into a
 * later place counts.
 */
function rowShowing(rows: StreamItem[], epoch: string, hit: Hit, exact: boolean): Row | undefined {
  let after = 0;
  for (const item of rows) {
    const place = item.timelineCursor;
    if (place?.epoch !== epoch) continue;
    if (place.seq < hit.seq) {
      after = Math.max(after, place.seq);
    } else if (item.kind === `${hit.role}_message` && (!exact || place.seq === hit.seq)) {
      return { id: item.id, seq: place.seq, after };
    } else if (item.kind === "user_message") {
      return undefined;
    }
  }
  return undefined;
}

export function createConversationFind(host: ConversationFindHost): ConversationFind {
  const state = signal<FindState>({
    open: false,
    query: "",
    status: "idle",
    selected: null,
    occurrence: 0,
    count: 0,
    failure: null,
  });
  const change = (next: Partial<FindState>) => state.set({ ...state.peek(), ...next });
  const cleared = { selected: null, occurrence: 0, count: 0, failure: null } as const;

  let held: { epoch: string | null; rows: StreamItem[] } = { epoch: null, rows: [] };
  /** Waits for a loaded message, looking again whenever the Pane's rows change. */
  const arrivals = new Set<() => void>();
  let result: Result | undefined;
  let work: AbortController | undefined;
  let typing: ReturnType<typeof setTimeout> | undefined;

  /** Stops whatever find was doing and takes the highlight away. */
  function halt() {
    clearTimeout(typing);
    typing = undefined;
    work?.abort();
    work = undefined;
    host.clear();
  }

  function begin(): AbortSignal {
    work = new AbortController();
    return work.signal;
  }

  function fail(failure: FindFailure) {
    halt();
    result = undefined;
    change({ status: "failed", selected: null, failure });
  }

  function failed(error: unknown, signal: AbortSignal) {
    if (!signal.aborted) fail(error instanceof Stopped ? error.reason : "connection");
  }

  /** Waits until `hit` has a row among the Pane's rows, for as long as a message may take. */
  function arrival(hit: Hit, epoch: string, signal: AbortSignal): Promise<Row> {
    return new Promise((resolve, reject) => {
      const end = (row?: Row) => {
        clearTimeout(timer);
        arrivals.delete(look);
        signal.removeEventListener("abort", giveUp);
        if (row) resolve(row);
        else reject(new Stopped("reveal"));
      };
      const look = () => {
        const row = rowShowing(held.rows, epoch, hit, false);
        if (row) end(row);
      };
      const giveUp = () => end();
      const timer = setTimeout(giveUp, ARRIVAL_MS);
      arrivals.add(look);
      signal.addEventListener("abort", giveUp, { once: true });
      if (signal.aborted) giveUp();
      else look();
    });
  }

  /** The row showing `hit`, loading its part of history first when the Pane does not hold it. */
  async function rowFor(hit: Hit, epoch: string, signal: AbortSignal): Promise<Row> {
    const known = hit.row;
    const stillHeld =
      known !== undefined &&
      held.rows.some(
        (item) =>
          item.id === known.id &&
          item.timelineCursor?.epoch === epoch &&
          item.timelineCursor.seq === known.seq,
      );
    let row = stillHeld ? known : rowShowing(held.rows, epoch, hit, true);
    if (!row) {
      await attempt(signal, "connection", () => host.load(epoch, hit.seq));
      row = await arrival(hit, epoch, signal);
    }
    signal.throwIfAborted();
    hit.row = row;
    return row;
  }

  /** Stands on hit `index`'s drawn match `drawn` and counts its place across the conversation. */
  function stand(found: Result, index: number, drawn: DrawnMatch) {
    const hit = found.hits[index];
    if (!hit) return;
    found.at = index;
    found.drawn = drawn;
    hit.count = drawn.count;
    const total = (hits: Hit[]) => hits.reduce((sum, { count }) => sum + count, 0);
    change({
      status: "settled",
      occurrence: total(found.hits.slice(0, index)) + drawn.occurrence,
      count: total(found.hits),
    });
  }

  /**
   * Shows the first message from hit `index` on, going `direction`, that draws a match: its first
   * match going forward, its last going back. A message that draws none leaves the result.
   */
  async function land(found: Result, index: number, direction: 1 | -1, signal: AbortSignal) {
    const epoch = found.epoch;
    if (epoch === null) return;
    change({ status: "moving", failure: null });
    for (let tries = found.hits.length; tries > 0 && found.hits.length > 0; tries--) {
      index = (index + found.hits.length) % found.hits.length;
      const hit = found.hits[index];
      if (!hit) break;
      const row = await rowFor(hit, epoch, signal);
      // The Host may find several pieces of what the Pane draws as one message (an answer split by
      // hidden task calls); they share the row's drawn count.
      found.hits = found.hits.filter(
        (other) =>
          other === hit || other.role !== hit.role || other.seq <= row.after || other.seq > row.seq,
      );
      index = found.hits.indexOf(hit);
      change({ selected: row.id });
      const drawn = await attempt(signal, "reveal", () =>
        host.reveal(row.id, found.query, direction > 0 ? 0 : -1, signal),
      );
      if (drawn.count > 0) return stand(found, index, drawn);
      found.hits.splice(index, 1);
      if (direction < 0) index--;
    }
    host.clear();
    change({ status: "settled", selected: null, occurrence: 0, count: 0 });
  }

  /** Asks the Host for every page of its answer, then shows the first match. */
  async function ask(query: string, signal: AbortSignal) {
    const found: Result = {
      query,
      epoch: null,
      hits: [],
      at: -1,
      drawn: { occurrence: 0, count: 0 },
    };
    result = found;
    const cursors = new Set<number>();
    try {
      let cursor: number | undefined;
      do {
        const page = await attempt(signal, "connection", () => host.search(query, cursor));
        const replaced =
          (found.epoch && page.epoch !== found.epoch) || (held.epoch && page.epoch !== held.epoch);
        if (replaced) throw new Stopped("historyChanged");
        found.epoch = page.epoch;
        for (const { seq, role, count } of page.locations) {
          found.hits.push({ seq, role, count });
        }
        cursor = page.nextCursor ?? undefined;
        if (cursor === undefined) continue;
        // A Host that hands back a cursor it gave before would page forever.
        if (cursors.has(cursor)) throw new Stopped("connection");
        cursors.add(cursor);
      } while (cursor !== undefined);
      await land(found, 0, 1, signal);
    } catch (error) {
      failed(error, signal);
    }
  }

  /** Steps to the drawn match beside the shown one, or on to the message beside it. */
  async function step(direction: 1 | -1) {
    const found = result;
    const { status, count, selected } = state.peek();
    if (!found || status !== "settled" || count === 0) return;
    halt();
    const signal = begin();
    change({ status: "moving" });
    try {
      const occurrence = found.drawn.occurrence + direction;
      if (selected && occurrence >= 0 && occurrence < found.drawn.count) {
        const drawn = await attempt(signal, "reveal", () =>
          host.reveal(selected, found.query, occurrence, signal),
        );
        if (drawn.count > 0) return stand(found, found.at, drawn);
      }
      await land(found, found.at + direction, direction, signal);
    } catch (error) {
      failed(error, signal);
    }
  }

  function search(query: string) {
    halt();
    result = undefined;
    const blank = !query.trim();
    change({ ...cleared, query, status: blank ? "idle" : "searching" });
    if (blank) return;
    const signal = begin();
    typing = setTimeout(() => {
      typing = undefined;
      void ask(query, signal);
    }, TYPING_PAUSE_MS);
  }

  return {
    state,
    search,
    open() {
      const { open, query } = state.peek();
      if (open) return;
      change({ open: true });
      if (query) search(query);
    },
    close() {
      halt();
      result = undefined;
      change({ ...cleared, open: false, status: "idle" });
    },
    retry: () => search(state.peek().query),
    next: () => void step(1),
    previous: () => void step(-1),
    history(epoch, rows) {
      held = { epoch, rows };
      const shown = result?.epoch;
      if (state.peek().open && epoch && shown && shown !== epoch) fail("historyChanged");
      for (const look of [...arrivals]) look();
    },
  };
}
