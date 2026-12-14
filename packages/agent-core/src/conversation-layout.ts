import {
  getAssistantMessageSpacing,
  getGapBetweenStreamItems,
} from "@stoa/agent-core/agent-stream/spacing";
import { continuesTurn, isTurnTrigger } from "@stoa/agent-core/agent-stream/turn-membership";
import type { StreamItem, TurnOutcomeItem } from "@stoa/agent-core/transcript";
import type { TurnTime } from "@stoa/agent-core/turn-clock";

export interface TurnFooterHost {
  itemId: string;
  items: StreamItem[];
  timing?: TurnTime;
  outcome?: TurnOutcomeItem["outcome"];
  startIndex: number;
}

export interface StreamLayoutItem {
  item: StreamItem;
  belowItem: StreamItem | null;
  gapBelow: number;
  assistantSpacing: ReturnType<typeof getAssistantMessageSpacing>;
  completedFooter: TurnFooterHost | null;
  phase: "streaming" | "complete";
}

export interface StreamLayout {
  history: StreamLayoutItem[];
  liveHead: StreamLayoutItem[];
  auxiliaryTurnFooter: TurnFooterHost | null;
}

interface StreamLayoutInput {
  isTurnActive: boolean;
  activeTurnId?: string | null;
  history: StreamItem[];
  liveHead: StreamItem[];
  timingByItemId: ReadonlyMap<string, TurnTime>;
}

type RowLocation = { items: StreamItem[]; index: number; item: StreamItem };
type RowLayout = {
  rows: StreamLayoutItem[];
  lastAnswer: RowLocation | null;
  outcome: TurnOutcomeItem | null;
};

const previousRow = new WeakMap<StreamItem, StreamLayoutItem>();
// One projection per resident history array suffices as the live boundary changes.
const historyCache = new WeakMap<
  StreamItem[],
  {
    layout: RowLayout;
    nextKey: string;
    dockedFooter?: string;
    hasDock: boolean;
    activeTurnId: string | null;
    timing: ReadonlyMap<string, TurnTime>;
  }
>();

function footer(
  { items, index, item }: RowLocation,
  timing: ReadonlyMap<string, TurnTime>,
): TurnFooterHost {
  const itemId = item.id;
  return { itemId, items, timing: timing.get(itemId), startIndex: index };
}

function trailingResponse(history: StreamItem[], liveHead: StreamItem[]): RowLocation | null {
  let host: RowLocation | null = null;
  let next: StreamItem | null = null;
  for (const items of [liveHead, history]) {
    for (let index = items.length - 1; index >= 0; index--) {
      const item = items[index];
      if (!item || (next && !continuesTurn(item, next))) return host;
      if (item.kind === "turn_outcome") return null;
      if (item.kind === "assistant_message" && host?.item.kind !== "assistant_message")
        host = { items, index, item };
      if (!next && item.kind === "tool_call") host = { items, index, item };
      next = item;
    }
  }
  return host;
}

function retainRow(next: StreamLayoutItem) {
  const prior = previousRow.get(next.item);
  const currentFooter = next.completedFooter;
  const priorFooter = prior?.completedFooter;
  const sameFooter =
    priorFooter === currentFooter ||
    (priorFooter &&
      currentFooter &&
      priorFooter.items === currentFooter.items &&
      priorFooter.startIndex === currentFooter.startIndex &&
      priorFooter.outcome === currentFooter.outcome &&
      priorFooter.timing === currentFooter.timing);
  if (
    prior &&
    sameFooter &&
    prior.belowItem === next.belowItem &&
    prior.phase === next.phase &&
    prior.assistantSpacing === next.assistantSpacing &&
    prior.gapBelow === next.gapBelow
  ) {
    return prior;
  }
  previousRow.set(next.item, next);
  return next;
}

function layoutRows(
  items: StreamItem[],
  {
    previous,
    next,
    nextDrawn,
    answer,
    outcome,
    dock,
    active,
    activeTurnId,
    timing,
  }: {
    previous: StreamItem | null;
    next: StreamItem | null;
    nextDrawn: StreamItem | null;
    answer: RowLocation | null;
    outcome: TurnOutcomeItem | null;
    dock: TurnFooterHost | null;
    active: boolean;
    activeTurnId: string | null;
    timing: ReadonlyMap<string, TurnTime>;
  },
  phase: StreamLayoutItem["phase"],
): RowLayout {
  let lastAnswer = answer;
  let above = previous;
  const rows = items.map((item, index) => {
    if (!continuesTurn(above, item)) {
      lastAnswer = null;
      outcome = null;
    }
    if (item.kind === "assistant_message") lastAnswer = { items, index, item };
    if (item.kind === "turn_outcome") outcome = item;
    above = item;

    const below = items[index + 1] ?? next;
    let drawnIndex = index + 1;
    while (items[drawnIndex]?.kind === "turn_outcome") drawnIndex++;
    const belowItem = items[drawnIndex] ?? nextDrawn;
    let completedFooter: TurnFooterHost | null = null;
    if (outcome && !continuesTurn(item, below)) {
      const boundary = lastAnswer ?? { items, index, item };
      if (outcome.turnId !== activeTurnId) {
        completedFooter = {
          ...footer(boundary, timing),
          timing: timing.get(outcome.id),
          outcome: outcome.outcome,
        };
      }
    } else if (item.kind !== "user_message" && below && !continuesTurn(item, below)) {
      const location = lastAnswer ?? (item.kind === "tool_call" ? { items, index, item } : null);
      if (location && location.item.id !== dock?.itemId) {
        completedFooter = footer(location, timing);
      }
    }
    // A marker can host the footer, but any following notice in that turn still needs its gap.
    const footerOnMarker =
      below?.kind === "turn_outcome" &&
      below.turnId !== activeTurnId &&
      continuesTurn(item, below) &&
      !continuesTurn(below, belowItem);
    return retainRow({
      item,
      belowItem,
      gapBelow:
        completedFooter || footerOnMarker || item.kind === "turn_outcome"
          ? 0
          : getGapBetweenStreamItems(item, belowItem),
      assistantSpacing: getAssistantMessageSpacing({
        item,
        hasFooterBelow:
          Boolean(completedFooter) || footerOnMarker || (!belowItem && (active || dock !== null)),
      }),
      completedFooter,
      phase,
    });
  });
  return { rows, lastAnswer, outcome };
}

export function layoutStream({
  isTurnActive,
  activeTurnId = null,
  history,
  liveHead,
  timingByItemId,
}: StreamLayoutInput) {
  const dockLocation = isTurnActive ? null : trailingResponse(history, liveHead);
  const dock = dockLocation ? footer(dockLocation, timingByItemId) : null;
  const firstLive = liveHead[0] ?? null;
  const firstDrawnLive = liveHead.find((row) => row.kind !== "turn_outcome") ?? null;
  const nextKey = JSON.stringify(
    [firstLive, firstDrawnLive].map(
      (row) => row && [row.id, row.kind, row.turnId, isTurnTrigger(row)],
    ),
  );
  const cached = historyCache.get(history);
  const hasDock = isTurnActive || dock !== null;
  const matches =
    cached?.nextKey === nextKey &&
    cached.dockedFooter === dock?.itemId &&
    cached.hasDock === hasDock &&
    cached.activeTurnId === activeTurnId &&
    cached.timing === timingByItemId;
  const layout = matches
    ? cached.layout
    : layoutRows(
        history,
        {
          previous: null,
          next: firstLive,
          nextDrawn: firstDrawnLive,
          answer: null,
          outcome: null,
          dock,
          active: isTurnActive,
          activeTurnId,
          timing: timingByItemId,
        },
        "complete",
      );
  if (!matches) {
    historyCache.set(history, {
      layout,
      nextKey,
      dockedFooter: dock?.itemId,
      hasDock,
      activeTurnId,
      timing: timingByItemId,
    });
  }
  const live = layoutRows(
    liveHead,
    {
      previous: history.at(-1) ?? null,
      next: null,
      nextDrawn: null,
      answer: layout.lastAnswer,
      outcome: layout.outcome,
      dock,
      active: isTurnActive,
      activeTurnId,
      timing: timingByItemId,
    },
    isTurnActive ? "streaming" : "complete",
  );

  return { history: layout.rows, liveHead: live.rows, auxiliaryTurnFooter: dock };
}
