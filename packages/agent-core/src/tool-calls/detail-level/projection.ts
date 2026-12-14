/**
 * The conversation's rows at the reader's level of tool detail. The overview folds each run of
 * calls into one row (`tool-runs`); the detailed level draws every call. Either way a plan
 * the agent is still asking about is left to its permission card: Claude's `ExitPlanMode` call
 * never draws, and a plan approval draws once decided, where it was asked.
 */

import {
  type GroupedHistory,
  type GroupedToolCalls,
  groupLiveToolCalls,
  prepareGroupedHistory,
} from "@stoa/agent-core/tool-runs";
import type { StreamItem } from "@stoa/agent-core/transcript";
import { type FoldedRun, foldRun } from "./overview/model";

export type ToolDetailLevel = "overview" | "detailed";
export type { FoldedRun };
export type FoldedRows = GroupedToolCalls<FoldedRun>;

/** Settled history grouped once for the overview, which the streaming head then extends. */
export type SettledRuns = {
  grouped: GroupedHistory<FoldedRun>;
  expandReasoning: boolean;
};

function leftToPermission(row: StreamItem): boolean {
  if (row.kind !== "tool_call") return false;
  const { name, status } = row.payload.data;
  return name === "ExitPlanMode" || (name === "plan_approval" && status === "running");
}

const shownRows = new WeakMap<readonly StreamItem[], StreamItem[]>();

/** `rows` without what permission cards draw; the same list when nothing is left out. */
function shown(rows: StreamItem[]): StreamItem[] {
  let result = shownRows.get(rows);
  if (!result) {
    result = rows.some(leftToPermission) ? rows.filter((row) => !leftToPermission(row)) : rows;
    shownRows.set(rows, result);
  }
  return result;
}

const noGroups: ReadonlyMap<string, FoldedRun> = new Map();

/** Groups settled history for the overview; the detailed level needs nothing prepared. */
export function foldSettledRuns(
  level: ToolDetailLevel,
  rows: StreamItem[],
  expandReasoning = false,
): SettledRuns | null {
  if (level === "detailed") return null;
  return {
    grouped: prepareGroupedHistory({
      tail: shown(rows),
      buildGroup: foldRun,
      autoExpandReasoning: expandReasoning,
    }),
    expandReasoning,
  };
}

export function foldRows(input: {
  level: ToolDetailLevel;
  tail: StreamItem[];
  head: StreamItem[];
  settled: SettledRuns | null;
  isTurnActive: boolean;
}): FoldedRows {
  const head = shown(input.head);
  if (input.level === "detailed")
    return {
      tail: shown(input.tail),
      head,
      groupsByHostId: noGroups,
      historyGroupUpdatesByHostId: noGroups,
    };
  const history = input.settled;
  if (!history) throw new Error("The overview needs its history grouped first");
  return groupLiveToolCalls({
    history: history.grouped,
    head,
    isTurnActive: input.isTurnActive,
    buildGroup: foldRun,
    autoExpandReasoning: history.expandReasoning,
  });
}
