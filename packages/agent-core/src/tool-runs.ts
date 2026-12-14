/**
 * Runs of work. Consecutive calls of one turn, and reasoning unless it is shown open, draw as one
 * row: the run's latest call under the id of its first. Plans, spoken messages, image generations
 * and what opens a turn stand alone. Settled history is grouped once; the streaming head
 * then adds runs or extends the last settled one without regrouping history
 * (`groupLiveToolCalls`).
 */
import { isTurnBoundary, isTurnTrigger } from "@stoa/agent-core/agent-stream/turn-membership";
import type { StreamItem, ThoughtItem, ToolCallItem } from "@stoa/agent-core/transcript";

export type GroupableItem = ToolCallItem | ThoughtItem;

/** A run of two or more calls; sealed once nothing more can join it. */
export interface ToolCallRun {
  id: string;
  calls: readonly GroupableItem[];
  latest: GroupableItem;
  isSealed: boolean;
}

/** Runs by the id of the row that draws them. */
export interface ToolCallGroupLookup<T> {
  readonly size: number;
  get(id: string): T | undefined;
  has(id: string): boolean;
}

export interface GroupedHistory<T> {
  tail: StreamItem[];
  groupsByHostId: Map<string, T>;
  /** The calls of the last run, which the streaming head may extend. */
  pendingCalls: readonly GroupableItem[];
}

export interface GroupedToolCalls<T> {
  tail: StreamItem[];
  head: StreamItem[];
  groupsByHostId: ToolCallGroupLookup<T>;
  /** Settled runs the head extended, which their rows in history must draw anew. */
  historyGroupUpdatesByHostId: ToolCallGroupLookup<T>;
}

const noRuns: ReadonlyMap<string, never> = new Map<string, never>();

function joinsRun(row: StreamItem, reasoningShown: boolean | undefined): row is GroupableItem {
  if (row.kind === "thought") return !reasoningShown;
  if (row.kind !== "tool_call" || isTurnTrigger(row)) return false;
  const { detail, name } = row.payload.data;
  return (
    detail.type !== "plan" &&
    detail.type !== "image_generation" &&
    name.trim().toLowerCase() !== "speak"
  );
}

export const isRunningCall = (row: GroupableItem) =>
  row.kind === "thought" ? row.status === "loading" : row.payload.data.status === "running";

/**
 * Collects rows into runs, writing each run's row to `rows` and each run of two or more to
 * `runs`. A first run may begin with calls `held` in settled history: that run's row is already
 * there, so it is written to `runs` only when the head changed it.
 */
class Runs<T> {
  #calls: GroupableItem[];
  #held: number;

  constructor(
    private readonly build: (run: ToolCallRun) => T,
    readonly runs: Map<string, T>,
    readonly rows: StreamItem[],
    held: readonly GroupableItem[] = [],
  ) {
    this.#calls = [...held];
    this.#held = held.length;
  }

  add(list: readonly StreamItem[], reasoningShown: boolean | undefined) {
    for (const row of list) {
      if (!joinsRun(row, reasoningShown)) {
        this.close(true);
        this.rows.push(row);
        continue;
      }
      if (isTurnBoundary(this.#calls.at(-1), row)) this.close(true);
      this.#calls.push(row);
    }
  }

  get running() {
    return this.#calls.some(isRunningCall);
  }

  /** Ends the current run; returns its calls. */
  close(sealed: boolean): GroupableItem[] {
    const calls = this.#calls;
    const [first, latest] = [calls[0], calls.at(-1)];
    if (first && latest) {
      const held = this.#held > 0;
      if (!held) this.rows.push(calls.length > 1 ? { ...latest, id: first.id } : latest);
      const changed = !held || !sealed || calls.length > this.#held;
      if (calls.length > 1 && changed)
        this.runs.set(first.id, this.build({ id: first.id, calls, latest, isSealed: sealed }));
    }
    this.#calls = [];
    this.#held = 0;
    return calls;
  }
}

export function prepareGroupedHistory<T>(input: {
  tail: StreamItem[];
  buildGroup(run: ToolCallRun): T;
  autoExpandReasoning?: boolean;
}): GroupedHistory<T> {
  const runs = new Runs(input.buildGroup, new Map(), []);
  runs.add(input.tail, input.autoExpandReasoning);
  const pendingCalls = runs.close(true);
  return {
    tail: runs.runs.size > 0 ? runs.rows : input.tail,
    groupsByHostId: runs.runs,
    pendingCalls,
  };
}

export function groupLiveToolCalls<T>(input: {
  history: GroupedHistory<T>;
  head: StreamItem[];
  isTurnActive: boolean;
  buildGroup(run: ToolCallRun): T;
  autoExpandReasoning?: boolean;
}): GroupedToolCalls<T> {
  const { history, head } = input;
  const runs = new Runs(input.buildGroup, new Map(), [], history.pendingCalls);
  runs.add(head, input.autoExpandReasoning);
  runs.close(!input.isTurnActive && !runs.running);

  const settled = history.groupsByHostId;
  const live = runs.runs;
  if (live.size === 0)
    return {
      tail: history.tail,
      head,
      groupsByHostId: settled,
      historyGroupUpdatesByHostId: noRuns,
    };

  const extended = new Map<string, T>();
  let added = 0;
  for (const [id, run] of live) {
    if (!settled.has(id)) added++;
    if (settled.has(id) || id === history.pendingCalls[0]?.id) extended.set(id, run);
  }
  return {
    tail: history.tail,
    head: runs.rows,
    groupsByHostId: {
      size: settled.size + added,
      has: (id) => live.has(id) || settled.has(id),
      get: (id) => (live.has(id) ? live.get(id) : settled.get(id)),
    },
    historyGroupUpdatesByHostId: extended.size > 0 ? extended : noRuns,
  };
}
