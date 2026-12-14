/**
 * Folding finished turns (the chat display's default). A turn that a prompt or a call opened and
 * that answered folds the work before its last answer, earlier answers included, into one summary
 * row after the row that opened it; opened, the summary shows that work again beneath it. What
 * interrupts a turn (a steering prompt, another session's message, compaction) stays in view. A
 * turn still running, or with nothing to fold, is drawn as it is. Generated images stay visible.
 */
import { continuesTurn, isTurnTrigger } from "@stoa/agent-core/agent-stream/turn-membership";
import {
  type RunSummary,
  summarizeRun,
} from "@stoa/agent-core/tool-calls/detail-level/overview/model";
import {
  getStreamItemMessageId,
  type StreamItem,
  type ThoughtItem,
  type ToolCallItem,
  type TurnSummaryItem,
} from "@stoa/agent-core/transcript";

type Work = ToolCallItem | ThoughtItem;

const isImageGeneration = (row: StreamItem) =>
  row.kind === "tool_call" && row.payload.data.detail.type === "image_generation";

/** The conversation with its turns folded, and how folded rows relate to their summaries. */
export interface TurnCollapse {
  tail: StreamItem[];
  /** Rows shown beneath an opened summary. */
  nestedItemIds: ReadonlySet<string>;
  /** Every folded row's id, to the id of the row that opened its turn. */
  hostIdByFoldedMessageId: ReadonlyMap<string, string>;
  /** Folded rows hidden behind a closed summary, to the id of the row that opened their turn. */
  hostIdByHiddenRowId: ReadonlyMap<string, string>;
  /** The summary of each folded turn, by the id of the row that opened it. */
  summaryRowsByHostId: ReadonlyMap<string, TurnSummaryItem>;
}

export interface CollapseTurnsInput {
  tail: StreamItem[];
  /** Whether the last turn may still be running, so it must not fold yet. */
  isLatestTurnOpen: boolean;
  /** Turns whose summary is open, by the id of the row that opened them. */
  expandedHostIds: ReadonlySet<string>;
  /** The calls a row stands for when it draws a run of them. */
  getGroupedCalls: (itemId: string) => readonly Work[] | undefined;
  /** The summaries of the last fold, kept while nothing they show changed. */
  previousSummaryRowsByHostId: ReadonlyMap<string, TurnSummaryItem>;
}

const nothing = {
  ids: new Set<string>() as ReadonlySet<string>,
  links: new Map<string, string>() as ReadonlyMap<string, string>,
  summaries: new Map<string, TurnSummaryItem>() as ReadonlyMap<string, TurnSummaryItem>,
};

/** A turn: the row that opened it (none before the first) and the rows after it, `[start, end)`. */
interface Turn {
  opener?: StreamItem;
  start: number;
  end: number;
}

function splitTurns(tail: readonly StreamItem[]): Turn[] {
  let current: Turn = { start: 0, end: tail.length };
  const turns = [current];
  tail.forEach((row, index) => {
    const opens = index === 0 ? isTurnTrigger(row) : !continuesTurn(tail[index - 1], row);
    if (!opens) return;
    current.end = index;
    current = { opener: row, start: index + 1, end: tail.length };
    turns.push(current);
  });
  return turns;
}

const sameTools = (a: RunSummary, b: RunSummary) =>
  (Object.keys(b) as (keyof RunSummary)[]).every((key) => a[key] === b[key]);

/** Whether `summary` still shows `opener`'s turn as it is now. */
function stillShows(
  summary: TurnSummaryItem,
  opener: StreamItem,
  expanded: boolean,
  tools: RunSummary,
) {
  const [kept, now] = [summary.timelineCursor, opener.timelineCursor];
  return (
    summary.expanded === expanded &&
    summary.turnId === opener.turnId &&
    (summary.timestamp?.getTime() ?? null) === (opener.timestamp?.getTime() ?? null) &&
    kept?.epoch === now?.epoch &&
    kept?.seq === now?.seq &&
    sameTools(summary.tools, tools)
  );
}

export function collapseTurns(conversation: CollapseTurnsInput): TurnCollapse {
  const { tail, expandedHostIds, getGroupedCalls } = conversation;
  const rows: StreamItem[] = [];
  const nested = new Set<string>();
  const folded = new Map<string, string>();
  const hidden = new Map<string, string>();
  const summaries = new Map<string, TurnSummaryItem>();
  // A loop, not a spread: a long conversation would pass too many arguments.
  const keep = (from: number, to: number) => {
    for (const row of tail.slice(from, to)) rows.push(row);
  };

  /** Folds `turn` into `rows`; false when it has nothing to fold. */
  function fold({ opener, start, end }: Turn & { opener: StreamItem }): boolean {
    if (!isTurnTrigger(opener)) return false;
    let answer = -1;
    for (let index = start; index < end; index++)
      if (tail[index]?.kind === "assistant_message") answer = index;
    if (answer <= start) return false;

    const open = expandedHostIds.has(opener.id);
    const work: Work[] = [];
    const shown: StreamItem[] = [];
    let earlierAnswer = false;
    for (const row of tail.slice(start, answer)) {
      earlierAnswer ||= row.kind === "assistant_message";
      const calls =
        (row.kind === "tool_call" && !isImageGeneration(row)) || row.kind === "thought"
          ? (getGroupedCalls(row.id) ?? [row])
          : null;
      if (calls && !isTurnTrigger(row)) for (const call of calls) work.push(call);
      for (const shownRow of open && calls ? calls : [row]) shown.push(shownRow);
    }
    const tools = summarizeRun(work);
    const { thoughtCount: _, ...counts } = tools;
    if (!earlierAnswer && Object.values(counts).every((count) => count === 0)) return false;

    const kept = conversation.previousSummaryRowsByHostId.get(opener.id);
    const summary: TurnSummaryItem =
      kept && stillShows(kept, opener, open, tools)
        ? kept
        : {
            kind: "turn_summary",
            id: `turn-summary:${opener.id}`,
            timestamp: opener.timestamp,
            ...(opener.turnId !== undefined ? { turnId: opener.turnId } : {}),
            ...(opener.timelineCursor ? { timelineCursor: opener.timelineCursor } : {}),
            hostId: opener.id,
            expanded: open,
            tools,
          };
    summaries.set(opener.id, summary);
    rows.push(summary);
    for (const row of shown) {
      const staysVisible =
        row.kind === "compaction" || isTurnTrigger(row) || isImageGeneration(row);
      if (staysVisible || open) rows.push(row);
      if (staysVisible) continue;
      folded.set(getStreamItemMessageId(row), opener.id);
      if (open) nested.add(row.id);
      else hidden.set(row.id, opener.id);
    }
    keep(answer, end);
    return true;
  }

  const turns = splitTurns(tail);
  turns.forEach((turn, index) => {
    if (turn.opener) rows.push(turn.opener);
    const finished = index < turns.length - 1 || !conversation.isLatestTurnOpen;
    const opener = turn.opener;
    if (!(finished && opener && fold({ ...turn, opener }))) keep(turn.start, turn.end);
  });

  if (summaries.size === 0)
    return {
      tail,
      nestedItemIds: nothing.ids,
      hostIdByFoldedMessageId: nothing.links,
      hostIdByHiddenRowId: nothing.links,
      summaryRowsByHostId: nothing.summaries,
    };
  return {
    tail: rows,
    nestedItemIds: nested,
    hostIdByFoldedMessageId: folded,
    hostIdByHiddenRowId: hidden,
    summaryRowsByHostId: summaries,
  };
}
