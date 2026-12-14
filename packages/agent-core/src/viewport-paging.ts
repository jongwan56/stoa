/**
 * Asking for a conversation's older pages as the reader nears its start. When the list is near its
 * top, or its rows do not fill it, and the Host has an older page, one page is asked for. Once the
 * Host answered and the list's place in history moved, the page is being painted: the list counts
 * its frames and says when it is painted, and the next page may follow. A list that fills the
 * screen asks only after the reader moved up again (`rearm`). A request the Host does not answer,
 * or answers without moving the list, fails after fifteen seconds and offers a retry. A
 * conversation that opens hidden is shown once paging has nothing left to do for it.
 */

/** How close to the list's top counts as at the start. */
const NEAR_START_PX = 96;
/** How long a page may take before it counts as failed. */
const PAGE_DEADLINE_MS = 15_000;

/** The list and the conversation's pages, as paging reads them. */
export interface PagingView {
  /** How far the list is scrolled from its top. */
  fromStart: number;
  /** The rows do not fill the list. */
  underfilled: boolean;
  hasOlder: boolean;
  loadingOlder: boolean;
  /** The list is laid out and shown with the Host's history in it, so it may ask. */
  ready: boolean;
  /** Changes with each older page received; null while not known. */
  progress: string | null;
}

/**
 * `idle` waits for the reader to move up, `armed` asks once the list is near its start, `asking`
 * has a request out, `painting` waits for a received page to be painted, and `failed` offers a
 * retry. `visible` is false while a conversation that opened on a page still being read is held
 * hidden.
 */
export interface PagingState {
  status: "idle" | "armed" | "asking" | "painting" | "failed";
  visible: boolean;
}

/** Whether a page is on its way: asked for, or received and being painted. */
export function isPaging({ status }: PagingState): boolean {
  return status === "asking" || status === "painting";
}

export interface OlderPaging {
  readonly state: PagingState;
  /** Looks at the list again: asks for a page if it should, or follows the one on its way. */
  check(): void;
  /** The received page has been painted. */
  painted(): void;
  /** Allows another request: after a failure, or once the reader moved up again. */
  rearm(): void;
  /** Shows a conversation held hidden. */
  reveal(): void;
  dispose(): void;
}

/**
 * A page asked for: the progress it started from, whether it fills a short list, and whether the
 * Host answered.
 */
interface Request {
  from: string;
  filling: boolean;
  answered: boolean;
}

export function createOlderPaging(input: {
  /** The conversation is shown from the start rather than held hidden. */
  visible: boolean;
  read(): PagingView | null;
  /** Asks the Host for the next older page; false when none was applied. */
  load(): Promise<boolean>;
  changed(state: PagingState): void;
  /** A received page is being painted; `painted` follows once it is. */
  paint(): void;
}): OlderPaging {
  let state: PagingState = { status: "idle", visible: input.visible };
  let out: Request | null = null;
  let deadline: ReturnType<typeof setTimeout> | undefined;

  function become(status: PagingState["status"], visible = state.visible) {
    if (status === state.status && visible === state.visible) return;
    state = { status, visible };
    input.changed(state);
  }

  function stopDeadline() {
    clearTimeout(deadline);
    deadline = undefined;
  }

  function drop() {
    stopDeadline();
    out = null;
  }

  /** Ends the request and shows the conversation. */
  function end(status: PagingState["status"]) {
    drop();
    become(status, true);
  }

  /**
   * Runs the request's deadline. An answered request whose list cannot be read (it is hidden)
   * holds it until the list is back; an unanswered one runs out even then.
   */
  function watch(request: Request, ready: boolean) {
    if (request.answered && !ready) return stopDeadline();
    if (deadline !== undefined) return;
    deadline = setTimeout(() => {
      deadline = undefined;
      if (out === request && (!request.answered || input.read()?.ready)) end("failed");
    }, PAGE_DEADLINE_MS);
  }

  function answer(request: Request, applied: boolean) {
    if (out !== request) return;
    if (!applied) return end("failed");
    request.answered = true;
    check();
  }

  function ask(from: string, filling: boolean) {
    const request: Request = { from, filling, answered: false };
    out = request;
    become("asking");
    watch(request, true);
    try {
      void input.load().then(
        (applied) => answer(request, applied),
        () => answer(request, false),
      );
    } catch {
      answer(request, false);
    }
  }

  function check() {
    const view = input.read();
    if (out) {
      watch(out, view?.ready === true);
      if (!out.answered || !view || state.status !== "asking") return;
      if (view.progress !== null && view.progress !== out.from) {
        become("painting");
        input.paint();
      } else if (!view.hasOlder) {
        end("idle");
      }
      return;
    }
    if (!view?.ready || state.status === "failed") return;
    // A list that fills the screen waits for the reader; it is shown as it is.
    if (state.status === "idle" && !view.underfilled) return become("idle", true);
    if (view.fromStart > NEAR_START_PX) return;
    if (!view.hasOlder) return end("idle");
    if (view.loadingOlder || view.progress === null) return;
    ask(view.progress, view.underfilled);
  }

  return {
    get state() {
      return state;
    },
    check,
    painted() {
      if (state.status !== "painting" || !out) return;
      const view = input.read();
      if (!view?.ready) return;
      const filled = out.filling && !view.underfilled;
      const near = view.fromStart <= NEAR_START_PX;
      drop();
      if (filled || (near && !view.hasOlder)) {
        become("idle", true);
      } else if (!near) {
        become("armed", true);
      } else {
        become("armed");
        check();
      }
    },
    rearm() {
      if (state.status === "idle" || state.status === "failed") become("armed", true);
      check();
    },
    reveal() {
      become(state.status, true);
    },
    dispose: drop,
  };
}
