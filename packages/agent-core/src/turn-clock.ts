/**
 * When each finished turn ended and how long it worked, for the footer under it. A turn works from
 * the prompt (or other trigger) that starts it to its last row. Its answers carry the time, or its
 * last tool call when it wrote no answer. Rows that begin partway into a turn know when it ended
 * but not how long it took; rows whose host history carried no timestamps carry neither.
 *
 * The times of a conversation's settled rows are kept per rows array, so the live rows growing
 * below them only read the live rows again.
 */
import { isTurnTrigger, startsNewTurn } from "@stoa/agent-core/agent-stream/turn-membership";
import type { StreamItem, TurnOutcomeItem } from "@stoa/agent-core/transcript";

/** A finished turn's end and, when its start is among the rows, how long it worked. */
export interface TurnTime {
  endedAt: Date;
  workedMs: number | null;
}

/** The finished turns' times by the IDs of the rows that show them, and the running turn's start. */
export interface ConversationTimes {
  byRow: ReadonlyMap<string, TurnTime>;
  runningSince: Date | null;
}

/** The turn being read: when it started, if known, its last row so far and its answers. */
interface ReadingTurn {
  since: Date | null;
  last: StreamItem | null;
  answers: string[];
  outcome?: TurnOutcomeItem;
  lastTime?: Date;
}

const nothingRead: ReadingTurn = { since: null, last: null, answers: [] };

/** Writes the time of the turn `turn` into `times`, under the rows that show it. */
function finish(turn: ReadingTurn, times: Map<string, TurnTime>) {
  const { since, last, answers, outcome, lastTime } = turn;
  const endedAt = outcome ? (outcome.timestamp ?? lastTime) : last?.timestamp;
  if (!endedAt) return;
  const time = {
    endedAt,
    workedMs: since ? Math.max(0, endedAt.getTime() - since.getTime()) : null,
  };
  const shownBy = outcome
    ? [outcome.id, ...answers]
    : !answers.length && last?.kind === "tool_call"
      ? [last.id]
      : answers;
  for (const id of shownBy) times.set(id, time);
}

/** Reads `rows` after `turn`, finishing every turn a later one follows; returns the turn left open. */
function readOn(rows: readonly StreamItem[], turn: ReadingTurn, times: Map<string, TurnTime>) {
  // A copy, since the turn read before may be the one settled rows keep.
  let reading = { ...turn, answers: [...turn.answers] };
  for (const row of rows) {
    if (startsNewTurn(row, reading.last)) {
      finish(reading, times);
      reading = { since: isTurnTrigger(row) ? row.timestamp : null, last: row, answers: [] };
    } else reading.last = row;
    if (row.kind === "assistant_message") reading.answers.push(row.id);
    if (row.timestamp) reading.lastTime = row.timestamp;
    if (row.kind === "turn_outcome") reading.outcome = row;
  }
  return reading;
}

/** What the settled rows give: their finished turns' times and the turn they leave open. */
interface Settled {
  times: Map<string, TurnTime>;
  open: ReadingTurn;
  /** The live rows' last added times and those joined with the settled ones. */
  joined?: { added: Map<string, TurnTime>; all: Map<string, TurnTime> };
}

const settledByRows = new WeakMap<StreamItem[], Settled>();

function settled(rows: StreamItem[]): Settled {
  let known = settledByRows.get(rows);
  if (!known) {
    const times = new Map<string, TurnTime>();
    known = { times, open: readOn(rows, nothingRead, times) };
    settledByRows.set(rows, known);
  }
  return known;
}

function sameTimes(left: ReadonlyMap<string, TurnTime>, right: ReadonlyMap<string, TurnTime>) {
  if (left.size !== right.size) return false;
  for (const [id, time] of left) {
    const other = right.get(id);
    if (!other || other.endedAt.getTime() !== time.endedAt.getTime()) return false;
    if (other.workedMs !== time.workedMs) return false;
  }
  return true;
}

/**
 * The times of the settled rows `tail` and the live rows `head` after them. While a turn runs
 * (`running`, since `runningSince`) the last turn is not finished. The map stays the same object
 * while the times it holds stay the same.
 */
export function conversationTimes(input: {
  tail: StreamItem[];
  head: StreamItem[];
  running: boolean;
  runningSince: Date | null;
}): ConversationTimes {
  const known = settled(input.tail);
  const added = new Map<string, TurnTime>();
  const open = readOn(input.head, known.open, added);
  if (!input.running || open.outcome) finish(open, added);
  const runningSince = input.running ? input.runningSince : null;
  if (!added.size) return { byRow: known.times, runningSince };
  if (!known.joined || !sameTimes(known.joined.added, added))
    known.joined = { added, all: new Map([...known.times, ...added]) };
  return { byRow: known.joined.all, runningSince };
}
