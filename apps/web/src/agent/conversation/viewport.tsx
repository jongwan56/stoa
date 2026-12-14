/**
 * The conversation's scrolling list. It opens at the end and, while the reader is there, follows
 * output as it grows, in the same paint. Scrolling up (wheel, keys, touch, the scrollbar, a middle
 * button drag) leaves the end and keeps the row being read where it is on screen while rows around
 * it change; reaching the end again follows again. Near the top it reads older history.
 *
 * Rows are drawn in three lanes: older history drawn only near the reader (on a wide layout, past
 * a long history), the recent history, and the rows still streaming. Each row keeps its element
 * while it stays in the list, whichever lane it moves to, so a streaming row updates in place.
 * Older rows sit at offsets summed from the heights they were drawn at, by row and column width,
 * or an estimate until they are drawn. Every layout change is settled before it is painted: a
 * ResizeObserver batch measures the older rows, then the reading position is put back (or the end
 * followed), all before the browser paints.
 *
 * A hidden list keeps its rows and place; shown again, it settles once, and follows to the end if
 * output arrived while it was hidden and it was following.
 */
import { text } from "@stoa/agent-core/i18n/text";
import { rowHeightGuess } from "@stoa/agent-core/message-measurements";
import {
  createReadingAnchor,
  type ReadingRowReplacements,
} from "@stoa/agent-core/reading-position";
import type { AnswerPosition } from "@stoa/agent-core/revealed-text";
import type {
  ConversationEntry,
  ConversationList,
  TriggerEdge,
} from "@stoa/agent-core/stream-viewport";
import { getStreamItemMessageId, type StreamItem } from "@stoa/agent-core/transcript";
import { isPaging } from "@stoa/agent-core/viewport-paging";
import {
  type Accessor,
  batch,
  type Child,
  computed,
  effect,
  For,
  onCleanup,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import { measureAgentWidth } from "../../agent-layout-metrics";
import { Button } from "../controls/button";
import { LoadingSpinner } from "../display/loading-spinner";
import { OverlayScrollbar } from "../scroll/overlay-scrollbar";
import { AnswerPositionContext } from "../stream/answer-position";
import { createHistoryPages } from "./conversation-history";
import { createMessageNavigation } from "./navigation";
import {
  boxSizes,
  createOutputFollow,
  isAtEnd,
  isLaidOut,
  isNearEnd,
  sameValues,
} from "./output-follow";
import { listenForScrollIntent, SCROLL_STEP_PX } from "./scroll-intent";
import { createRowHeights, laneOffsets, rowsToDraw } from "./virtual-list";

/** Above the first row: the older-history slot (32px) under the list's top padding (16px). */
const LANE_TOP = 48;
/** Older rows drawn beyond each edge of the screen. */
const OVERSCAN = 8;
/** How long after opening the list checks once more that it reached the end. */
const OPENING_RECHECK_MS = 200;
/** WebKit tiled-backing tile height; aligning streaming scrollHeight prevents bottom-tile churn. */
const STREAM_TILE_STEP_PX = 512;
/** Reclaim scrolled-past WebKit tiles after this much streaming growth. */
const STREAM_TILE_RECLAIM_STEP_PX = STREAM_TILE_STEP_PX * 3;
/** Wait past `revealedText` catch-up before releasing trailing tile slack after a turn ends. */
const STREAM_TILE_SETTLE_MS = 350;

export interface ConversationLanes {
  historyVirtualized: StreamItem[];
  historyMounted: StreamItem[];
  liveHead: StreamItem[];
}

export type Lane = "virtual" | "mounted" | "live";

/** A row as the list draws it: which lane it is in, and where in that lane. */
export interface ListedRow {
  row: StreamItem;
  lane: Lane;
  index: number;
}

type RowBox = { id: string; top: number; height: number };

export interface ViewportProps {
  /** The conversation's agent; another one opens at its end. */
  agentId: Accessor<string>;
  lanes: Accessor<ConversationLanes>;
  /** Draws a row's content; the list gives it its element. */
  row(listed: Accessor<ListedRow>): Child;
  /** What stands below the rows (the turn footer). */
  auxiliary: Child;
  /** Whether there is anything below the rows, and a value that changes when it does. */
  auxiliaryState: Accessor<unknown>;
  hasAuxiliary: Accessor<boolean>;
  empty: Child;
  /** Rows replaced by another after history was folded, for the reading position. */
  replacements: Accessor<ReadingRowReplacements | undefined>;
  route: Accessor<ConversationEntry | null>;
  /** The Host's history is in: the list may open at its end and read older pages. */
  authoritative: Accessor<boolean>;
  /** The first page is still being read: the list stays hidden until it is in. */
  initiallyLoading: boolean;
  revealInitialHistory: Accessor<boolean | undefined>;
  hasOlder: Accessor<boolean>;
  loadingOlder: Accessor<boolean>;
  /** Changes with each older page received (or window shown). */
  olderProgress: Accessor<string | null>;
  loadOlder(): Promise<boolean>;
  /** Tells whether the reader is near the end, as it changes. */
  nearEnd(near: boolean): void;
  compact: Accessor<boolean>;
  /** The reading column's width, which unmeasured rows are estimated at. */
  maxWidth: Accessor<number>;
  /** The message find selected; its rows stay drawn. */
  findMessageId: Accessor<string | null>;
  /** The Pane is shown. */
  shown: Accessor<boolean>;
  /** A turn is actively streaming output into the list. */
  streaming?: Accessor<boolean>;
  /** Extra room at the list's end so the last row clears floating controls (such as the track). */
  bottomInset?: Accessor<number>;
  /** Receives the list's handle. */
  handle(handle: ConversationList): void;
}

/** The row list, reused entry by entry so a row whose place did not change keeps its value. */
function listRows() {
  let previous = new Map<string, ListedRow>();
  return (lanes: ConversationLanes, virtual: readonly number[]): ListedRow[] => {
    const next = new Map<string, ListedRow>();
    const listed: ListedRow[] = [];
    const add = (row: StreamItem | undefined, lane: Lane, index: number) => {
      if (!row) return;
      const last = previous.get(row.id);
      const entry =
        last && last.row === row && last.lane === lane && last.index === index
          ? last
          : { row, lane, index };
      next.set(row.id, entry);
      listed.push(entry);
    };
    for (const index of virtual) add(lanes.historyVirtualized[index], "virtual", index);
    lanes.historyMounted.forEach((row, index) => {
      add(row, "mounted", index);
    });
    lanes.liveHead.forEach((row, index) => {
      add(row, "live", index);
    });
    previous = next;
    return listed;
  };
}

const sameNumbers = (a: readonly number[], b: readonly number[]) => sameValues(a, b);

export function ConversationViewport(props: ViewportProps): Child {
  let list: HTMLDivElement | undefined;
  let column: HTMLDivElement | undefined;
  let rowsBox: HTMLDivElement | undefined;
  let below: HTMLDivElement | undefined;
  let slackBox: HTMLDivElement | undefined;
  const scroller = signal<HTMLElement | null>(null);

  const following = signal(true);
  const answerPosition = signal<AnswerPosition>("visible");
  const anchor = createReadingAnchor();
  const heights = createRowHeights();
  /** Changes when a drawn older row's height changes. */
  const measured = signal(0);
  const columnWidth = signal(0);
  const scrollTop = signal(0);
  const screenHeight = signal(0);

  // Where the reader last was, to tell which way the list moved.
  let lastTop = 0;
  // A disclosure changed its row: once settled at the end, the list follows again.
  let disclosed = false;
  // Hidden, just shown with nothing changed (keep the place the browser restores), or shown.
  let phase: "hidden" | "resumed" | "shown" = "hidden";
  let shownWith: readonly unknown[] | undefined;
  let sizes: readonly number[] | undefined;
  let checkResume = false;
  // Trailing tile-alignment slack applied only while following a streaming turn.
  let tailSlack = 0;
  let lastReclaimHeight = 0;
  let streamAligned = false;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let reclaimFrames: [number, number] | null = null;

  let intent: ReturnType<typeof listenForScrollIntent> | null = null;
  const follow = (value: boolean) => {
    following.set(value);
    if (value) {
      answerPosition.set("visible");
      intent?.forget();
    }
  };
  const shown = () => untrack(props.shown);
  const isStreaming = () => Boolean(props.streaming && untrack(props.streaming));
  const replacements = () => untrack(props.replacements);

  function cancelReclaim() {
    if (reclaimFrames !== null) {
      cancelAnimationFrame(reclaimFrames[0]);
      cancelAnimationFrame(reclaimFrames[1]);
      reclaimFrames = null;
    }
    if (list && list.style.overflowY === "hidden") list.style.overflowY = "";
  }

  function clearTailSlack() {
    if (tailSlack === 0) return;
    tailSlack = 0;
    if (slackBox) slackBox.style.height = "0px";
  }

  function resetStreamingTiles() {
    clearTimeout(settleTimer);
    settleTimer = undefined;
    cancelReclaim();
    clearTailSlack();
    streamAligned = false;
    lastReclaimHeight = 0;
  }

  /** Rebuilds WebKit's composited scroll backing after long streaming growth so off-screen tiles drop. */
  function reclaimTiles() {
    if (!list || !shown() || !following.peek() || navigation.settling()) return;
    if (typeof requestAnimationFrame !== "function") return;
    cancelReclaim();
    const target = list;
    const savedTop = target.scrollTop;
    target.style.overflowY = "hidden";
    const f1 = requestAnimationFrame(() => {
      const f2 = requestAnimationFrame(() => {
        reclaimFrames = null;
        if (target.style.overflowY === "hidden") target.style.overflowY = "";
        if (shown() && following.peek()) {
          const endTop =
            tailSlack > 0
              ? Math.max(0, target.scrollHeight - tailSlack - target.clientHeight)
              : target.scrollHeight;
          target.scrollTop = Math.max(savedTop, endTop);
        } else {
          target.scrollTop = savedTop;
        }
      });
      if (reclaimFrames) reclaimFrames[1] = f2;
    });
    reclaimFrames = [f1, 0];
  }

  /** Aligns streaming scrollHeight to whole tile rows while following so WebKit reuses bottom tiles. */
  function alignStreamingTiles() {
    if (!list || !column || !slackBox || !shown() || !following.peek()) {
      clearTailSlack();
      return;
    }
    if (!streamAligned && !isStreaming()) {
      clearTailSlack();
      return;
    }
    const contentHeight = column.offsetHeight;
    if (contentHeight <= list.clientHeight) {
      clearTailSlack();
      return;
    }
    streamAligned = true;
    const aligned = Math.ceil(contentHeight / STREAM_TILE_STEP_PX) * STREAM_TILE_STEP_PX;
    const nextSlack = aligned - contentHeight;
    if (nextSlack !== tailSlack) {
      tailSlack = nextSlack;
      slackBox.style.height = nextSlack > 0 ? `${nextSlack}px` : "0px";
      // Content that shrank (a card folded or answered) moves the end up. Without the slack the
      // browser would bring the list back to it; with it the list would stay past the end, where
      // following leaves it as an overscroll and the reader's next press clears the slack under
      // the pointer.
      const end = Math.max(0, list.scrollHeight - nextSlack - list.clientHeight);
      if (list.scrollTop > end) list.scrollTop = end;
    }
    if (!isNearEnd(list, 256, tailSlack)) {
      lastReclaimHeight = aligned;
    } else if (lastReclaimHeight === 0) {
      lastReclaimHeight = aligned;
    } else if (aligned - lastReclaimHeight >= STREAM_TILE_RECLAIM_STEP_PX) {
      lastReclaimHeight = aligned;
      reclaimTiles();
    }
  }

  function finishStreamingTiles() {
    clearTimeout(settleTimer);
    settleTimer = undefined;
    const hadGrowth = streamAligned;
    streamAligned = false;
    lastReclaimHeight = 0;
    clearTailSlack();
    if (!hadGrowth || !list || !shown() || !following.peek()) return;
    output.jump();
    if (list.scrollHeight > list.clientHeight * 2) reclaimTiles();
  }

  // Older rows: their offsets, and which of them to draw.
  const older = computed(() => props.lanes().historyVirtualized);
  const offsets = computed(() => {
    measured();
    const width = columnWidth();
    const estimateWidth = props.maxWidth();
    return laneOffsets(
      older().map((row) => heights.get(row.id, width) ?? rowHeightGuess(row, estimateWidth)),
    );
  });
  const olderHeight = computed(() => offsets().at(-1) ?? 0);
  const findRows = computed(() => {
    const id = props.findMessageId();
    if (!id) return [];
    const indices: number[] = [];
    older().forEach((row, index) => {
      if (getStreamItemMessageId(row) === id) indices.push(index);
    });
    return indices;
  });
  const drawnOlder = computed(
    () => {
      const rows = older();
      if (rows.length === 0) return [];
      // The row being read stays drawn, so its place can be put back.
      const reading = anchor.getRowId(replacements());
      const pinned = reading === null ? -1 : rows.findIndex((row) => row.id === reading);
      return rowsToDraw({
        offsets: offsets(),
        top: scrollTop() - LANE_TOP,
        height: screenHeight(),
        overscan: OVERSCAN,
        pinned: [...findRows(), pinned],
      });
    },
    { equals: sameNumbers },
  );
  const toList = listRows();
  const listed = computed(() => toList(props.lanes(), drawnOlder()));

  // Older row elements drawn, which the resize observer measures.
  const olderElements = new Set<HTMLElement>();
  let observer: ResizeObserver | null = null;

  /** Measures the drawn older rows; true if one changed height. */
  function measureOlder(forceWidth = false): boolean {
    if (!column) return false;
    if (!forceWidth && olderElements.size === 0 && columnWidth.peek() > 0) return false;
    const width = measureAgentWidth(column, "historyColumn");
    let changed = false;
    batch(() => {
      columnWidth.set(width);
      for (const element of olderElements) {
        const id = element.dataset.historyRowId;
        if (id !== undefined && heights.set(id, width, element.getBoundingClientRect().height))
          changed = true;
      }
      if (changed) measured.update((count) => count + 1);
    });
    return changed;
  }

  /** Measure the named row or all drawn rows in list coordinates, remembering their heights. */
  function readRows(only: string | null = null): RowBox[] | null {
    if (!list || !column) return null;
    const origin = list.scrollTop - list.getBoundingClientRect().top;
    const width = column.getBoundingClientRect().width;
    const boxes: RowBox[] = [];
    const selector =
      only === null ? "[data-history-row-id]" : `[data-history-row-id="${CSS.escape(only)}"]`;
    for (const element of column.querySelectorAll<HTMLElement>(selector)) {
      const id = element.dataset.historyRowId;
      if (id === undefined) continue;
      const { top, height } = element.getBoundingClientRect();
      heights.set(id, width, height);
      boxes.push({ id, top: top + origin, height });
    }
    return boxes;
  }

  function moveTo(top: number) {
    if (!list) return;
    list.scrollTop = top;
    lastTop = list.scrollTop;
    scrollTop.set(list.scrollTop);
  }

  /** Puts the row being read back where it was, unless the list follows the end or lands a jump. */
  function keepReadingPosition(only: string | null = null) {
    if (!list || !shown()) return;
    if (following.peek() || navigation.settling()) {
      anchor.observe([]);
      return;
    }
    const rows = readRows(only);
    if (!rows) return;
    const top = anchor.reconcile(list.scrollTop, rows, false, replacements());
    if (Math.abs(top - list.scrollTop) > 0.5) moveTo(top);
    if (disclosed) {
      disclosed = false;
      if (isAtEnd(list)) follow(true);
    }
  }

  const reportEnd = () => {
    if (!shown()) return;
    const near = isNearEnd(list ?? null, 64, tailSlack);
    props.nearEnd(near);
    answerPosition.set(
      !list || following.peek() || near
        ? "visible"
        : isNearEnd(list, list.clientHeight, tailSlack)
          ? "near"
          : "far",
    );
  };

  const output = createOutputFollow({
    list: () => list ?? null,
    shown,
    following: () => following.peek(),
    tailSlack: () => tailSlack,
    moved(box) {
      lastTop = box.scrollTop;
      scrollTop.set(box.scrollTop);
      props.nearEnd(isNearEnd(box, 64, tailSlack));
      pages.check();
    },
  });

  const navigation = createMessageNavigation({
    list: () => list ?? null,
    shown,
    offsetOfUndrawn(messageId) {
      const index = untrack(older).findIndex((row) => row.id === messageId);
      if (index < 0) return null;
      return LANE_TOP + (untrack(offsets)[index] ?? 0);
    },
    leaveEnd() {
      resetStreamingTiles();
      output.cancel();
      follow(false);
      props.nearEnd(false);
    },
  });

  const pages = createHistoryPages({
    startHidden: props.initiallyLoading,
    load: () => props.loadOlder(),
    read() {
      if (!list || !shown() || !isLaidOut(list)) return null;
      const occupied =
        (rowsBox?.getBoundingClientRect().height ?? 0) +
        (below?.getBoundingClientRect().height ?? 0);
      return {
        fromStart: list.scrollTop,
        underfilled: occupied < list.clientHeight,
        hasOlder: untrack(props.hasOlder),
        loadingOlder: untrack(props.loadingOlder),
        progress: untrack(props.olderProgress),
        ready:
          untrack(props.authoritative) &&
          (!following.peek() || isNearEnd(list, 64, tailSlack)) &&
          !navigation.settling(),
      };
    },
  });

  function leaveEnd() {
    resetStreamingTiles();
    output.cancel();
    follow(false);
    pages.reveal();
    pages.rearm();
  }

  function scrolled() {
    if (!list) return;
    if (!shown() || !isLaidOut(list)) {
      scrollTop.set(list.scrollTop);
      return;
    }
    const top = list.scrollTop;
    const moved = top - lastTop;
    lastTop = top;
    if (moved < -SCROLL_STEP_PX && intent?.tookUpward()) {
      if (following.peek()) leaveEnd();
      else pages.rearm();
    }
    // The rows for the new place are drawn before the row being read is taken from them.
    scrollTop.set(top);
    if (!following.peek() && !navigation.settling()) {
      if (moved > SCROLL_STEP_PX && isAtEnd(list)) follow(true);
      else if (Math.abs(moved) > SCROLL_STEP_PX) {
        const rows = readRows();
        if (rows) anchor.observe(rows);
        anchor.scroll(top);
      }
    }
    reportEnd();
    pages.check();
  }

  /** After a resize: measure, put the reader back or follow the end, and look for older pages. */
  function resized() {
    if (!list || !shown()) return;
    measureOlder(true);
    screenHeight.set(list.clientHeight);
    scrollTop.set(list.scrollTop);
    const next = boxSizes(list);
    const unchanged = sameValues(sizes, next);
    sizes = next;
    if (checkResume) {
      checkResume = false;
      if (unchanged) return;
    }
    if (following.peek() && (streamAligned || isStreaming())) {
      alignStreamingTiles();
      sizes = boxSizes(list);
    }
    // A streaming resize only needs the current landmark. A user scroll reads all
    // rows again before choosing the next one, as does a change in the row list.
    keepReadingPosition(isStreaming() ? anchor.getRowId(replacements()) : null);
    reportEnd();
    pages.check();
    if (!following.peek()) return;
    // The column observer reports each new size before paint. A second jump on the
    // next frame can force layout of the next batch of streaming text.
    if (isStreaming()) output.jump();
    else output.settle();
  }

  /** After the rows or what is below them changed. */
  function redrawn() {
    if (!list) return;
    if (!shown()) {
      phase = "hidden";
      checkResume = false;
      return;
    }
    measureOlder();
    if (following.peek() && (streamAligned || isStreaming())) alignStreamingTiles();
    keepReadingPosition();
    const signature = [list, window.innerWidth, window.innerHeight, ...drawState()];
    const resumed = phase === "hidden" && sameValues(shownWith, signature);
    phase = resumed ? "resumed" : "shown";
    checkResume = resumed;
    shownWith = signature;
    if (!resumed && following.peek()) {
      output.cancel();
      output.jump();
    }
  }

  /** After the pages or the lanes' lengths changed. */
  function paged() {
    if (!shown()) return;
    if (phase === "resumed") phase = "shown";
    else reportEnd();
    pages.check();
  }

  // What the list shows; a change after the list was hidden means it does not resume as it was.
  const route = computed(() => props.route());
  const ready = computed(() => !route() || props.authoritative());
  const entry = computed(() => route()?.requestKey ?? props.agentId());
  const drawState = () =>
    untrack(() => [entry(), ready(), props.lanes(), props.auxiliaryState(), olderHeight()]);

  // Work that reads the laid-out list runs once the current change is drawn, before paint.
  const after = (task: () => void) => {
    let queued = false;
    return () => {
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        task();
      });
    };
  };
  const afterRedraw = after(redrawn);
  const afterPaging = after(paged);
  effect(() => {
    props.shown();
    entry();
    ready();
    props.lanes();
    props.auxiliaryState();
    olderHeight();
    afterRedraw();
  });
  effect(() => {
    props.shown();
    props.hasOlder();
    props.loadingOlder();
    props.authoritative();
    props.olderProgress();
    olderHeight();
    const { historyVirtualized, historyMounted, liveHead } = props.lanes();
    void [historyVirtualized.length, historyMounted.length, liveHead.length];
    afterPaging();
  });

  onCleanup(() => {
    clearTimeout(settleTimer);
    cancelReclaim();
    clearTailSlack();
    output.cancel();
    navigation.cancel();
  });

  // Track streaming start/end to align growing tiles and reclaim off-screen tiles once settled.
  effect(() => {
    const active = props.streaming?.() === true;
    untrack(() => {
      if (active) {
        clearTimeout(settleTimer);
        settleTimer = undefined;
      } else if (streamAligned) {
        clearTimeout(settleTimer);
        settleTimer = setTimeout(finishStreamingTiles, STREAM_TILE_SETTLE_MS);
      }
    });
  });

  // Hidden: nothing waits for a frame, and the observers stop.
  effect(() => {
    if (props.shown()) return;
    untrack(() => {
      clearTimeout(settleTimer);
      settleTimer = undefined;
      cancelReclaim();
      clearTailSlack();
      streamAligned = false;
      lastReclaimHeight = 0;
      output.cancel();
      pages.pause();
      navigation.cancel();
    });
  });
  effect(() => {
    // The list is drawn after this runs first; it sets `scroller` once it is.
    const box = scroller();
    if (!props.shown() || !box) return;
    untrack(() => {
      if (!column) return;
      queueMicrotask(() => {
        if (!shown()) return;
        screenHeight.set(box.clientHeight);
        if (checkResume) return;
        reportEnd();
        pages.check();
      });
      if (typeof ResizeObserver !== "undefined") {
        const watching = new ResizeObserver(resized);
        watching.observe(box);
        watching.observe(column);
        for (const element of olderElements) watching.observe(element, { box: "border-box" });
        observer = watching;
      }
      const listening = listenForScrollIntent(box, {
        onScroll: scrolled,
        atHistoryStart: () => pages.rearm(),
      });
      const releaseForUser = () => {
        if (reclaimFrames !== null) cancelReclaim();
        if (tailSlack > 0) clearTailSlack();
      };
      box.addEventListener("wheel", releaseForUser, { capture: true, passive: true });
      box.addEventListener("touchstart", releaseForUser, { capture: true, passive: true });
      box.addEventListener("pointerdown", releaseForUser, { capture: true, passive: true });
      intent = listening;
      onCleanup(() => {
        observer?.disconnect();
        observer = null;
        box.removeEventListener("wheel", releaseForUser, { capture: true });
        box.removeEventListener("touchstart", releaseForUser, { capture: true });
        box.removeEventListener("pointerdown", releaseForUser, { capture: true });
        listening.dispose();
        intent = null;
      });
    });
  });

  // Opening a conversation (or coming back to it from a route) lands at its end, unless the reader
  // already scrolled away while its history was still coming in.
  let opened: string | null = null;
  effect(() => {
    const key = entry();
    const isReady = ready();
    const routed = route() !== null;
    const visible = props.shown();
    untrack(() => {
      if (!isReady) {
        opened = null;
        return;
      }
      if (!visible || opened === key) return;
      opened = key;
      if (routed && !following.peek()) return;
      follow(true);
      output.settle();
      const recheck = setTimeout(() => {
        if (following.peek() && list && !isNearEnd(list)) output.later();
      }, OPENING_RECHECK_MS);
      onCleanup(() => clearTimeout(recheck));
    });
  });

  effect(() => {
    if (props.revealInitialHistory()) untrack(() => pages.reveal());
  });

  function holdRow(id: string, apply: () => void, edge: TriggerEdge) {
    resetStreamingTiles();
    output.cancel();
    follow(false);
    const box = list ? readRows()?.find((row) => row.id === id) : undefined;
    if (box && list) anchor.pin(box, edge, list.scrollTop);
    disclosed = true;
    apply();
    queueMicrotask(() => {
      measureOlder();
      keepReadingPosition();
    });
  }

  props.handle({
    focus: () => list?.focus({ preventScroll: true }),
    scrollToBottom() {
      resetStreamingTiles();
      follow(true);
      output.settle();
    },
    keepEnd() {
      if (following.peek()) output.later();
    },
    holdRow,
    showMessage: (id, landing) => navigation.go(id, landing),
  });

  function RowFrame(frame: { listed: Accessor<ListedRow> }): Child {
    const id = untrack(frame.listed).row.id;
    const lane = computed(() => frame.listed().lane);
    const index = computed(() => frame.listed().index);
    const isOlder = computed(() => lane() === "virtual");
    return (
      <div
        ref={(element: HTMLDivElement) => {
          effect(() => {
            if (!isOlder()) return;
            olderElements.add(element);
            observer?.observe(element, { box: "border-box" });
            onCleanup(() => {
              olderElements.delete(element);
              observer?.unobserve(element);
            });
          });
        }}
        class={() =>
          isOlder() ? "absolute top-0 left-0 flex w-full flex-col" : "flex w-full flex-col"
        }
        data-index={() => (isOlder() ? index() : undefined)}
        data-history-row-id={id}
        data-message-id={id}
        style={() =>
          isOlder() ? { transform: `translateY(${offsets()[index()] ?? 0}px)` } : undefined
        }
      >
        {props.row(frame.listed)}
      </div>
    );
  }

  const paging = computed(() => pages.state());
  const scrollbar = computed(() => !props.compact());
  const isEmpty = computed(() => {
    if (props.hasAuxiliary()) return false;
    const { historyVirtualized, historyMounted, liveHead } = props.lanes();
    return historyVirtualized.length + historyMounted.length + liveHead.length === 0;
  });

  return (
    <div class="relative min-h-0 min-w-0 flex-1" data-window-content>
      <div
        ref={(element: HTMLDivElement) => {
          list = element;
          lastTop = element.scrollTop;
          scroller.set(element);
        }}
        tabIndex={-1}
        data-testid="agent-chat-scroll"
        id={() =>
          older().length > 0
            ? "agent-chat-scroll-web-dom-virtualized"
            : "agent-chat-scroll-web-dom-scroll"
        }
        data-overlay-scrollbar={() => (scrollbar() ? "true" : undefined)}
        class="h-full w-full overflow-x-hidden overflow-y-auto outline-none"
        style={() => {
          const inset = props.bottomInset?.() ?? 0;
          return {
            overscrollBehaviorY: "contain",
            overflowAnchor: following() ? "auto" : "none",
            scrollbarWidth: scrollbar() ? "none" : undefined,
            scrollPaddingBottom: inset > 0 ? `${16 + inset}px` : undefined,
            opacity: paging().visible ? undefined : "0",
          };
        }}
      >
        <div
          ref={(element: HTMLDivElement) => {
            column = element;
          }}
          class={() =>
            `box-border flex min-h-full flex-col py-4 ${props.compact() ? "px-2" : "px-4"}`
          }
        >
          <div
            data-testid="older-history-slot"
            class="flex h-8 shrink-0 items-center justify-center"
          >
            {() => {
              const state = paging();
              if (isPaging(state))
                return (
                  <div data-testid="load-older-history-spinner">
                    <LoadingSpinner size="small" color="var(--muted-foreground)" />
                  </div>
                );
              if (props.hasOlder() && state.status === "failed")
                return (
                  <Button size="sm" variant="ghost" onPress={() => pages.rearm()}>
                    {text("paneFind.retry")}
                  </Button>
                );
              return null;
            }}
          </div>
          <div
            ref={(element: HTMLDivElement) => {
              rowsBox = element;
            }}
            class="relative w-full"
          >
            <div class="shrink-0" style={() => ({ height: `${olderHeight()}px` })} />
            <AnswerPositionContext.Provider value={answerPosition}>
              <For each={listed} keyBy={(entry) => entry.row.id}>
                {(entry) => <RowFrame listed={entry} />}
              </For>
            </AnswerPositionContext.Provider>
          </div>
          <div
            ref={(element: HTMLDivElement) => {
              below = element;
            }}
            class="flex w-full flex-col"
          >
            {props.auxiliary}
          </div>
          <Show when={isEmpty}>{props.empty}</Show>
          <div
            aria-hidden="true"
            class="pointer-events-none shrink-0"
            style={() => ({ height: `${props.bottomInset?.() ?? 0}px` })}
          />
        </div>
        <div
          ref={(element: HTMLDivElement) => {
            slackBox = element;
          }}
          aria-hidden="true"
          class="pointer-events-none shrink-0"
          style={{ height: "0px" }}
        />
      </div>
      <Show when={() => !paging().visible}>
        <div
          data-testid="agent-initial-fill"
          class="pointer-events-none absolute inset-0 flex items-center justify-center"
        >
          <LoadingSpinner size="large" color="var(--muted-foreground)" />
        </div>
      </Show>
      <Show when={scrollbar}>
        <OverlayScrollbar
          scroller={scroller}
          tailSlack={() => tailSlack}
          onUserScrollUp={leaveEnd}
        />
      </Show>
    </div>
  );
}
