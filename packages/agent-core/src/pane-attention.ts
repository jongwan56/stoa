/**
 * Clearing an agent's unread notice once the person actually looks at its Pane.
 *
 * - Simply returning focus to the Stoa window (`windowActive: false -> true`) never auto-reads
 *   an already-open Pane, so clicking another tab from a blurred window, Cmd+Tabbing back to run
 *   a shortcut, or closing a covering window never swallows unread completions.
 * - Entering a Pane (`paneFocused: false -> true` while `windowActive`) with an unread notice
 *   marks it read after a brief dwell once ready and near the end of the conversation, so rapid
 *   tab cycling or `Cmd+W` pass-throughs do not mark intermediate Panes read.
 * - Direct interaction inside the Pane (pointer press, non-shortcut typing/keys, downward wheel
 *   at the end, or scrolling to the end) marks it read once ready and near the end.
 * - Both Server read receipts (`looked`) and Agent Host attention (`clear`) share `canRead` so
 *   they stay consistent. A permission notice still recalls the person's notification receipt
 *   (`looked`) while leaving the Host's pending permission notice intact until answered.
 */

export const READ_DWELL_MS = 600;
const PENDING_CLICK_WINDOW_MS = 250;

const IGNORED_KEYS = new Set([
  "Meta",
  "Control",
  "Alt",
  "Shift",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "Escape",
  "Tab",
  "ContextMenu",
  "OS",
  "Process",
  "Dead",
  "AltGraph",
  "Fn",
  "FnLock",
  "Hyper",
  "Super",
  "Symbol",
]);

/** Whether a keyboard event interacts with the Pane itself rather than a modifier or app shortcut. */
export function isPaneInteractionKey(event: {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
}): boolean {
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  if (!event.key || IGNORED_KEYS.has(event.key)) return false;
  if (/^F\d{1,2}$/.test(event.key)) return false;
  return true;
}

/** The Pane and its agent's notice, as the person sees them. */
export interface NoticeView {
  /** The Stoa window is visible and has OS focus. */
  windowActive: boolean;
  /** This Pane is shown and is the focused Pane of its Tab. */
  paneFocused: boolean;
  /** The Pane is connected and its conversation history is synced. */
  ready: boolean;
  /** The conversation viewport is at or near the bottom where new answers appear. */
  atEnd: boolean;
  /** The agent has an unread notice on the Host. */
  notice: boolean;
  /** The Server has unread notifications or outcomes for this person on this Pane. */
  unread?: boolean;
  reason: "finished" | "response" | "error" | "permission" | null;
}

export function noticeReader(host: {
  canRead?(): boolean;
  looked?(): void;
  clear(): Promise<void>;
  onError(error: unknown): void;
  dwellMs?: number;
}) {
  const dwellMs = host.dwellMs ?? READ_DWELL_MS;
  let view: NoticeView | undefined;
  /** An entry into this Pane (or reaching the end) waiting to settle for `dwellMs`. */
  let pendingDwell = false;
  /** Direct pointer interaction inside this Pane while its window or Pane was taking focus. */
  let pendingClickUntil = 0;
  let dwellTimer: ReturnType<typeof setTimeout> | undefined;
  let clearing = false;

  const hasUnread = (current: NoticeView) => current.notice || Boolean(current.unread);

  function cancelDwell() {
    if (dwellTimer !== undefined) {
      clearTimeout(dwellTimer);
      dwellTimer = undefined;
    }
  }

  async function clear() {
    clearing = true;
    const failed = await host.clear().then(
      () => null,
      (error: unknown) => ({ error }),
    );
    clearing = false;
    if (failed) host.onError(failed.error);
  }

  function commitRead(force: boolean) {
    if (!view?.ready) return;
    if (!force) {
      if (!view.windowActive || !view.paneFocused || !view.atEnd) return;
      if (host.canRead && !host.canRead()) return;
    }
    pendingDwell = false;
    pendingClickUntil = 0;
    cancelDwell();
    host.looked?.();
    if (view.notice && view.reason !== "permission" && !clearing) void clear();
  }

  function schedule() {
    if (!view?.windowActive || !view.paneFocused || !view.ready) {
      cancelDwell();
      return;
    }
    if (pendingClickUntil > Date.now() && view.atEnd) {
      commitRead(false);
      return;
    }
    if (!pendingDwell || !view.atEnd) {
      cancelDwell();
      return;
    }
    if (!hasUnread(view)) {
      // Entered a Pane with nothing unread: consume the entry so a later finish waits for intent.
      pendingDwell = false;
      cancelDwell();
      return;
    }
    if (host.canRead && !host.canRead()) {
      // An unattended load or focus without recent user input must not arm a delayed auto-read.
      pendingDwell = false;
      cancelDwell();
      return;
    }
    if (dwellTimer !== undefined) return;
    if (dwellMs <= 0) {
      commitRead(false);
      return;
    }
    dwellTimer = setTimeout(() => {
      dwellTimer = undefined;
      if (pendingDwell) commitRead(false);
    }, dwellMs);
  }

  return {
    /** Direct interaction inside this Pane (click, non-shortcut key, downward wheel). */
    interact() {
      if (!view) return;
      if (!view.windowActive || !view.paneFocused) {
        if (view.ready && view.atEnd) pendingClickUntil = Date.now() + PENDING_CLICK_WINDOW_MS;
        return;
      }
      commitRead(false);
    },
    /** A prompt was sent in this Pane, advancing the conversation regardless of scroll. */
    send() {
      if (!view?.ready) return;
      commitRead(true);
    },
    /** Clears Host attention after an explicit shell menu/handle action marked this Pane read. */
    clearNotice() {
      pendingDwell = false;
      pendingClickUntil = 0;
      cancelDwell();
      if (view?.ready && view.notice && view.reason !== "permission" && !clearing) void clear();
    },
    /** Cancels any armed dwell/click auto-read after an explicit shell menu marked this Pane unread. */
    cancelPending() {
      pendingDwell = false;
      pendingClickUntil = 0;
      cancelDwell();
    },
    update(next: NoticeView) {
      const prev = view;
      view = { ...next };
      if (!next.paneFocused) {
        pendingDwell = false;
        cancelDwell();
        return;
      }
      if (!next.windowActive) {
        pendingDwell = false;
        cancelDwell();
        return;
      }
      const enteredPane = !prev?.paneFocused;
      const reachedEnd = Boolean(
        prev?.paneFocused && prev.windowActive && !prev.atEnd && next.atEnd,
      );
      if (enteredPane) {
        pendingDwell = true;
      } else if (reachedEnd && hasUnread(next)) {
        pendingDwell = true;
      }
      schedule();
    },
    dispose() {
      pendingDwell = false;
      pendingClickUntil = 0;
      cancelDwell();
    },
  };
}
