/**
 * Reading up to the conversation's start: when the reader comes near the top of the list (or the
 * list does not fill the screen) the next older page is asked for, and the state of that request
 * is a signal the list draws as a spinner or a retry. The list waits for the page to be painted
 * before it counts it as done. A conversation that opens on a page still being read stays hidden
 * until the first page is in place.
 */
import { createHistoryPaintQueue } from "@stoa/agent-core/history-paint";
import {
  createOlderPaging,
  type PagingState,
  type PagingView,
} from "@stoa/agent-core/viewport-paging";
import { type Accessor, onCleanup, signal } from "@stoa/view";

export interface HistoryPages {
  state: Accessor<PagingState>;
  /** Looks again at the list: asks for a page if it should, or counts the one being painted. */
  check(): void;
  /** Shows a conversation that was hidden while its first page was read. */
  reveal(): void;
  /** Allows another request (after a failure, or once the reader moved up again). */
  rearm(): void;
  /** Stops counting the frames of a page being painted (the list was hidden). */
  pause(): void;
}

export function createHistoryPages(input: {
  /** The conversation opens on a page still being read, hidden until `reveal`. */
  startHidden: boolean;
  /** The list's geometry and the conversation's pages now, or null while it cannot be read. */
  read(): PagingView | null;
  load(): Promise<boolean>;
}): HistoryPages {
  const state = signal<PagingState>({ status: "idle", visible: !input.startHidden });
  // Nothing is asked for before the list's first frame is drawn.
  let drawn = false;
  const read = () => {
    const now = input.read();
    return now && { ...now, ready: drawn && now.ready };
  };
  const pages = createOlderPaging({
    visible: !input.startHidden,
    read,
    load: () => input.load(),
    changed: (next) => state.set(next),
    paint: () => paints.schedule(),
  });
  const paints = createHistoryPaintQueue({
    request: (task) => requestAnimationFrame(task),
    cancel: (task) => cancelAnimationFrame(task),
    read() {
      const now = read();
      if (!now || pages.state.status !== "painting") return "stop";
      return now.loadingOlder ? "wait" : "count";
    },
    settled: () => pages.painted(),
  });
  const first = requestAnimationFrame(() => {
    drawn = true;
    pages.check();
  });
  onCleanup(() => {
    cancelAnimationFrame(first);
    paints.clear();
    pages.dispose();
  });

  return {
    state,
    check() {
      pages.check();
      if (pages.state.status === "painting") paints.schedule();
    },
    reveal: () => pages.reveal(),
    rearm: () => pages.rearm(),
    pause: () => paints.clear(),
  };
}
