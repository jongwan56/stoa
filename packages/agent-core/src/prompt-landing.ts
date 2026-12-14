/**
 * Landing a message at the top of the list. After the list jumps to a message, rows above it may
 * still be laying out and push it away, so over the next frames the list is moved back under it
 * until it has held its place for two frames, the list cannot scroll far enough (the message is
 * near the end), the reader scrolls, or 24 frames have passed.
 */

/** Room kept above a landed message. */
export const LANDING_INSET_PX = 8;
const FRAME_LIMIT = 24;
const STEADY_FRAMES = 2;
/** How far off its place a message may be and still count as there. */
const TOLERANCE_PX = 1;

/** The list, as landing reads and moves it. */
export interface LandingList {
  /** Where message `messageId` is drawn on the screen; null while it is not drawn. */
  messageTop(messageId: string): number | null;
  /** Where the list's top is on the screen. */
  listTop(): number;
  scrolling(): Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">;
  scrollTo(top: number): void;
  /** Calls `stop` when the reader scrolls the list; returns what stops listening. */
  onReaderScroll(stop: () => void): () => void;
}

export interface Landing {
  /** Lands message `messageId`, replacing the landing in progress. */
  start(messageId: string): void;
  cancel(): void;
  /** Whether a landing is still being corrected. */
  active(): boolean;
}

export function createLanding({
  list,
  frame,
  cancelFrame,
}: {
  list: LandingList;
  frame(task: () => void): number;
  cancelFrame(id: number): void;
}): Landing {
  /** Ends the landing in progress; null when none is. */
  let current: (() => void) | null = null;

  function start(messageId: string) {
    current?.();
    let framesLeft = FRAME_LIMIT;
    let steady = 0;
    let pending: number | undefined;
    let unlisten: (() => void) | undefined;
    const end = () => {
      if (current !== end) return;
      current = null;
      if (pending !== undefined) cancelFrame(pending);
      unlisten?.();
    };

    /** How far the message is below its place; null while it is not drawn. */
    const offset = () => {
      const top = list.messageTop(messageId);
      return top === null ? null : top - list.listTop() - LANDING_INSET_PX;
    };

    /** Corrects the list once; whether another frame is needed. */
    const correct = (): boolean => {
      const off = offset();
      if (off === null) return true;
      if (Math.abs(off) <= TOLERANCE_PX) return ++steady < STEADY_FRAMES;
      steady = 0;
      list.scrollTo(list.scrolling().scrollTop + off);
      const { scrollTop, scrollHeight, clientHeight } = list.scrolling();
      const atEnd = scrollTop >= Math.max(0, scrollHeight - clientHeight) - TOLERANCE_PX;
      return !atEnd || (offset() ?? 0) <= TOLERANCE_PX;
    };

    const tick = () => {
      pending = undefined;
      if (current !== end) return;
      const again = correct();
      if (current !== end) return;
      if (again && --framesLeft > 0) pending = frame(tick);
      else end();
    };

    current = end;
    const stopListening = list.onReaderScroll(end);
    // The reader may have scrolled while the listener was being added.
    if (current !== end) return stopListening();
    unlisten = stopListening;
    pending = frame(tick);
  }

  return {
    start,
    cancel: () => current?.(),
    active: () => current !== null,
  };
}
