/**
 * How much of a loaded conversation the list shows. A conversation opens on its recent rows (twenty,
 * widened to whole turns); reading further up first shows more of what the Pane already holds, a
 * window's worth at a time, and only then asks the Host for an older page.
 *
 * The window is held by the row it starts at, so a page prepended above it or replies added below
 * leave the reader's rows where they are. If that row goes (the transcript was replaced), the window
 * starts again from the recent rows.
 */
import { continuesTurn } from "@stoa/agent-core/agent-stream/turn-membership";
import type { StreamItem } from "@stoa/agent-core/transcript";
import { type Accessor, computed, signal, untrack } from "@stoa/view/reactive";

const RECENT_ROWS = 20;

/** How many recent rows a window holds at least; a test fixture may set it. */
export function recentRowCount(): number {
  const configured = (globalThis as Record<string, unknown>)
    .__STOA_E2E_WEB_MOUNTED_RECENT_STREAM_ITEMS;
  if (typeof configured !== "number" || !Number.isFinite(configured) || configured < 1)
    return RECENT_ROWS;
  return Math.trunc(configured);
}

/** The first row of a window of at least `count` rows ending before `end`, moved up to its turn's start. */
function windowStart(items: readonly StreamItem[], end: number, count: number): number {
  let start = Math.max(0, end - count);
  while (start > 0 && continuesTurn(items[start - 1], items[start])) start--;
  return start;
}

/** Where a window of the last `count` rows of `rows` (or more, to whole turns) begins. */
export function recentWindowStart(rows: readonly StreamItem[], count: number): number {
  return windowStart(rows, rows.length, count);
}

/** Where the window begins: at a row, at the very start (`null`), or not decided yet. */
type Boundary = string | null | undefined;

export interface HistoryWindow {
  /** The index of the first row shown. */
  start: Accessor<number>;
  /** Whether rows the Pane holds are hidden above the window. */
  hasLocalHistory: Accessor<boolean>;
  /**
   * Shows held rows above the window: a window's worth, or down from `messageId`'s turn. False
   * when there was nothing to show (the message is not held, or already shown).
   */
  revealLoadedHistory(messageId?: string): boolean;
  /** Shows held rows if there are any, or asks for an older page; true if either happened. */
  loadOlder(): Promise<boolean>;
}

export function createHistoryWindow(input: {
  items: Accessor<StreamItem[]>;
  loadRemoteOlder(): boolean | Promise<boolean>;
}): HistoryWindow {
  let boundary: Boundary;
  const moved = signal(0);

  const start = computed(() => {
    moved();
    const rows = input.items();
    let index = boundary === null ? 0 : -1;
    if (typeof boundary === "string") {
      const id = boundary;
      index = rows.findIndex((row) => row.id === id);
    }
    if (index < 0) {
      index = windowStart(rows, rows.length, recentRowCount());
      // An emptied transcript lets every row that comes later show.
      if (rows.length > 0) boundary = index === 0 ? null : rows[index]?.id;
      else if (boundary !== undefined) boundary = null;
    }
    return index;
  });

  function reveal(messageId?: string): boolean {
    const from = start.peek();
    if (from === 0) return false;
    const rows = untrack(input.items);
    let next: number;
    if (messageId === undefined) next = windowStart(rows, from, recentRowCount());
    else {
      const target = rows.findIndex((row) => row.id === messageId);
      if (target < 0 || target >= from) return false;
      next = windowStart(rows, target + 1, 1);
    }
    if (next === from) return false;
    boundary = next === 0 ? null : (rows[next]?.id ?? null);
    moved.update((count) => count + 1);
    return true;
  }

  return {
    start,
    hasLocalHistory: computed(() => start() > 0),
    revealLoadedHistory: reveal,
    async loadOlder() {
      return reveal() || (await input.loadRemoteOlder());
    },
  };
}
