/**
 * Which part of a conversation the Web list draws and how: the history from the window's first row,
 * split into older rows drawn only near the reader (on a wide layout with a long history) and the
 * recent rows drawn always, then the rows still streaming.
 */
import { recentRowCount, recentWindowStart } from "./history-window";
import type { StreamItem } from "./transcript";
import { conversationTimes } from "./turn-clock";

const DEFAULT_LIMIT = 100;
const none: StreamItem[] = [];

/** How long a wide layout's history grows before its older rows are drawn only near the reader. */
export function webVirtualizationLimit(): number {
  const configured = (globalThis as Record<string, unknown>)
    .__STOA_E2E_WEB_PARTIAL_VIRTUALIZATION_THRESHOLD;
  if (typeof configured !== "number" || !Number.isFinite(configured) || configured < 1)
    return DEFAULT_LIMIT;
  return Math.trunc(configured);
}

interface Split {
  from: number;
  recent: number;
  history: StreamItem[];
  virtual: StreamItem[];
  mounted: StreamItem[];
}

/** The last split of each transcript array, so an unchanged one keeps its arrays. */
const splits = new WeakMap<StreamItem[], Split>();

function split(tail: StreamItem[], from: number, compact: boolean): Split {
  const last = splits.get(tail);
  const history = last && last.from === from ? last.history : from > 0 ? tail.slice(from) : tail;
  const recent = compact || history.length <= webVirtualizationLimit() ? 0 : recentRowCount();
  if (last && last.from === from && last.recent === recent) return last;
  const cut = recent ? recentWindowStart(history, recent) : 0;
  const result: Split = {
    from,
    recent,
    history,
    virtual: cut ? history.slice(0, cut) : none,
    mounted: cut ? history.slice(cut) : history,
  };
  splits.set(tail, result);
  return result;
}

export function layoutConversationWindow(input: {
  tail: StreamItem[];
  head: StreamItem[];
  compact: boolean;
  /** The first transcript row the window shows. */
  historyStart?: number;
  /** A turn runs, since `runningSince` when known. */
  running: boolean;
  runningSince: Date | null;
}) {
  const { history, virtual, mounted } = split(input.tail, input.historyStart ?? 0, input.compact);
  return {
    history,
    segments: { historyVirtualized: virtual, historyMounted: mounted, liveHead: input.head },
    times: conversationTimes({
      tail: history,
      head: input.head,
      running: input.running,
      runningSince: input.runningSince,
    }),
  };
}
