/**
 * Bringing a message to the top of the conversation (find, a jump to a prompt). The list goes to
 * the message (or, for an older row not drawn, to where it will be drawn) and then keeps correcting
 * over the next frames while rows above it finish laying out, until it holds still, the reader
 * scrolls, or the caller's occurrence is gone.
 */
import { createLanding, LANDING_INSET_PX } from "@stoa/agent-core/prompt-landing";
import type { MatchLanding } from "@stoa/agent-core/stream-viewport";

const scrollingKeys = new Set(["ArrowDown", "ArrowUp", "Home", "End", "PageDown", "PageUp", " "]);

function drawnTop(list: HTMLElement, messageId: string): number | null {
  const row = list.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`);
  return row ? row.getBoundingClientRect().top : null;
}

/** The reader takes over: a wheel, a touch or a scrolling key in the list. */
function onReaderScroll(list: HTMLElement, changed: () => void): () => void {
  const events = new AbortController();
  const options = { passive: true, signal: events.signal };
  list.addEventListener("wheel", changed, options);
  list.addEventListener("touchstart", changed, options);
  list.addEventListener(
    "keydown",
    (event) => {
      if (scrollingKeys.has(event.key)) changed();
    },
    options,
  );
  return () => events.abort();
}

export interface MessageNavigation {
  go(messageId: string, occurrence?: MatchLanding): void;
  /** Whether a landing is still being corrected. */
  settling(): boolean;
  cancel(): void;
}

export function createMessageNavigation(input: {
  list(): HTMLElement | null;
  shown(): boolean;
  /** Where an older row that is not drawn will be, as a scroll offset; null if it is not there. */
  offsetOfUndrawn(messageId: string): number | null;
  /** The list leaves its end for the message. */
  leaveEnd(): void;
}): MessageNavigation {
  let occurrence: MatchLanding | undefined;
  let stopListening: (() => void) | undefined;
  const landing = createLanding({
    list: {
      messageTop(messageId) {
        if (occurrence) return occurrence.signal.aborted ? null : occurrence.top();
        const list = input.list();
        return list ? drawnTop(list, messageId) : null;
      },
      listTop: () => input.list()?.getBoundingClientRect().top ?? 0,
      scrolling() {
        const list = input.list();
        return {
          scrollTop: list?.scrollTop ?? 0,
          scrollHeight: list?.scrollHeight ?? 0,
          clientHeight: list?.clientHeight ?? 0,
        };
      },
      scrollTo(top) {
        const list = input.list();
        if (list) list.scrollTop = top;
      },
      onReaderScroll(stop) {
        const list = input.list();
        return list ? onReaderScroll(list, stop) : () => {};
      },
    },
    frame: (task) => requestAnimationFrame(task),
    cancelFrame: (task) => cancelAnimationFrame(task),
  });

  function cancel() {
    landing.cancel();
    stopListening?.();
    stopListening = undefined;
    occurrence = undefined;
  }

  return {
    cancel,
    settling: () => landing.active(),
    go(messageId, target) {
      cancel();
      const list = input.list();
      if (!input.shown() || !list || target?.signal.aborted) return;
      input.leaveEnd();
      const top = drawnTop(list, messageId);
      if (top !== null) {
        list.scrollTop += top - list.getBoundingClientRect().top - LANDING_INSET_PX;
      } else {
        const offset = input.offsetOfUndrawn(messageId);
        if (offset === null) return;
        list.scrollTop = offset;
      }
      if (target) {
        occurrence = target;
        const abort = () => cancel();
        target.signal.addEventListener("abort", abort, { once: true });
        stopListening = () => target.signal.removeEventListener("abort", abort);
      }
      landing.start(messageId);
    },
  };
}
