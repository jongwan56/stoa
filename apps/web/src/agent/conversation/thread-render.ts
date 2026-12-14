/**
 * What the conversation shows of its transcript: the rows as the reader's display settings fold
 * them (tool runs, whole turns), the window of history shown, where each row sits and which turn's
 * footer stands under the rows, and the older pages. A hidden conversation keeps showing what it
 * showed when it was hidden, and takes up the newest transcript when shown again.
 */
import { layoutStream, type StreamLayoutItem } from "@stoa/agent-core/conversation-layout";
import { createConversationPresentation } from "@stoa/agent-core/conversation-presentation";
import { layoutConversationWindow } from "@stoa/agent-core/conversation-window";
import { createHistoryWindow } from "@stoa/agent-core/history-window";
import type { TurnView } from "@stoa/agent-core/live-turn";
import type { ConversationDetail } from "@stoa/agent-core/pane-settings";
import { getStreamItemMessageId, type StreamItem } from "@stoa/agent-core/transcript";
import { type Accessor, computed, signal, untrack } from "@stoa/view";
import type { TurnRail } from "./transcript-row";

/** The older pages of a conversation that has them, given by the Pane that shows it. */
export type ConversationPages = {
  hasOlder: boolean;
  isLoadingOlder: boolean;
  progressKey: string | null;
  onLoadOlder(): boolean | Promise<boolean>;
};

type Shown = { tail: StreamItem[]; head: StreamItem[]; turn: TurnView };

const sameShown = (a: Shown, b: Shown) =>
  a.tail === b.tail && a.head === b.head && a.turn === b.turn;
const byId = (rows: StreamLayoutItem[]) => new Map(rows.map((row) => [row.item.id, row]));
const messageIds = (rows: StreamItem[]) => new Set(rows.map(getStreamItemMessageId));

export function conversationTimeline(input: {
  tail: Accessor<StreamItem[]>;
  head: Accessor<StreamItem[]>;
  turn: Accessor<TurnView>;
  shown: Accessor<boolean>;
  compact: Accessor<boolean>;
  display: Accessor<ConversationDetail>;
  autoExpandReasoning: Accessor<boolean>;
  pages: Accessor<ConversationPages>;
}) {
  let kept: Shown | undefined;
  const shown = computed(
    () => {
      if (input.shown() || !kept)
        kept = { tail: input.tail(), head: input.head(), turn: input.turn() };
      return kept;
    },
    { equals: sameShown },
  );
  const activeTurn = computed(() => shown().turn);
  const running = computed(() => activeTurn().running);

  // Turns the reader opened while collapsed turns are shown.
  const openedTurns = signal<ReadonlySet<string>>(new Set());
  const toggleTurn = (id: string, open: boolean) => {
    const before = untrack(openedTurns);
    if (before.has(id) === open) return;
    const after = new Set(before);
    if (open) after.add(id);
    else after.delete(id);
    openedTurns.set(after);
  };

  const present = createConversationPresentation();
  const projection = computed(() => {
    const { tail, head, turn } = shown();
    return present({
      tail,
      head,
      display: input.display(),
      autoExpandReasoning: input.autoExpandReasoning(),
      expandedTurnHostIds: openedTurns(),
      isTurnActive: turn.running,
      activeTurnId: turn.turnId,
    });
  });
  const rows = computed(() => projection().tail);

  const window = createHistoryWindow({
    items: rows,
    loadRemoteOlder: () => untrack(input.pages).onLoadOlder(),
  });
  // An append to the same live answer changes its body, not its neighbours,
  // turn boundaries or position. Let the row consume the latest item directly.
  // The column ResizeObserver follows actual growth as paced Markdown is drawn.
  const liveItems = computed(() => projection().head);
  const streamingLayoutHead = computed(liveItems, {
    equals(before, after) {
      if (before === after) return true;
      const a = before[0];
      const b = after[0];
      return (
        before.length === 1 &&
        after.length === 1 &&
        a?.kind === "assistant_message" &&
        b?.kind === "assistant_message" &&
        a.id === b.id &&
        a.turnId === b.turnId &&
        a.messageId === b.messageId
      );
    },
  });
  const layout = computed(() =>
    layoutConversationWindow({
      tail: rows(),
      // A finished turn can still have a live row. Its footer needs the latest
      // text, fork cursor and timestamp, including any late updates.
      head: running() ? streamingLayoutHead() : liveItems(),
      compact: input.compact(),
      historyStart: window.start(),
      running: running(),
      runningSince: activeTurn().startedAt,
    }),
  );
  const history = computed(() => layout().history);
  const live = computed(() => layout().segments.liveHead);
  const timing = computed(() => layout().times);
  const geometry = computed(() =>
    layoutStream({
      isTurnActive: running(),
      activeTurnId: activeTurn().turnId,
      history: history(),
      liveHead: live(),
      timingByItemId: timing().byRow,
    }),
  );
  const historyRows = computed(() => geometry().history);
  const liveRows = computed(() => geometry().liveHead);
  const historyPlaces = computed(() => byId(historyRows()));
  const livePlaces = computed(() => byId(liveRows()));
  const historyMessages = computed(() => messageIds(history()));
  const liveMessages = computed(() => messageIds(live()));
  const nested = computed(() => projection().turns.nestedItemIds);

  return {
    lanes: computed(() => layout().segments, {
      equals: (a, b) =>
        a.historyVirtualized === b.historyVirtualized &&
        a.historyMounted === b.historyMounted &&
        a.liveHead === b.liveHead,
    }),
    projection,
    liveItems,
    running,
    /** Where the current turn started, while one runs. */
    since: computed(() => timing().runningSince),
    /** The finished turn whose footer stands under the rows. */
    footer: computed(() => geometry().auxiliaryTurnFooter),
    toggleTurn,
    /** Where a history row sits, or a streaming row when `live`. */
    placement(id: string, live: boolean) {
      return (live ? livePlaces() : historyPlaces()).get(id);
    },
    /** The rail of an opened turn around a row. */
    rail({ item, belowItem }: StreamLayoutItem): TurnRail {
      const opened = nested();
      if (opened.has(item.id))
        return belowItem && opened.has(belowItem.id) ? "nested" : "lastNested";
      return item.kind === "turn_summary" && item.expanded ? "openedHost" : "none";
    },
    /** Every row find searches, the streaming ones after the transcript. */
    findItems: computed(() => {
      const { tail, head } = shown();
      return head.length ? tail.concat(head) : tail;
    }),
    isMessageShown: (id: string) => liveMessages().has(id) || historyMessages().has(id),
    /** Shows a message the Pane holds but the list hides: opens its turn, or widens the window. */
    reveal(id: string): boolean {
      const host = untrack(projection).turns.hostIdByFoldedMessageId.get(id);
      if (host && !untrack(openedTurns).has(host)) {
        toggleTurn(host, true);
        return true;
      }
      return window.revealLoadedHistory(id);
    },
    paging: {
      loadOlder: () => window.loadOlder(),
      hasOlder: computed(() => window.hasLocalHistory() || input.pages().hasOlder),
      loading: computed(() => input.pages().isLoadingOlder),
      progress: computed(() => `${input.pages().progressKey ?? "local"}:${window.start()}`),
    },
  };
}
