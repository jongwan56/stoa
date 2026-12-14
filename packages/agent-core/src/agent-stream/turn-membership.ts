import type { StreamItem } from "@stoa/agent-core/transcript";

/** A row next to another, or nothing past either end of a list. */
type Neighbour = StreamItem | null | undefined;

/**
 * Whether `row` starts a turn: a prompt, or a call that carries another session's message or a
 * heartbeat. Rows with Host turn ids follow those ids instead.
 */
export function isTurnTrigger(row: StreamItem): boolean {
  if (row.kind === "user_message") return true;
  if (row.kind !== "tool_call" || row.payload.source !== "agent") return false;
  const call = row.payload.data;
  return call.agentMessage !== undefined || call.name === "heartbeat";
}

/** Whether `next` belongs to the same turn as `previous`, the row before it. */
export function continuesTurn(previous: Neighbour, next: Neighbour): boolean {
  if (previous == null || next == null) return false;
  const [before, after] = [previous.turnId, next.turnId];
  if (before !== undefined && after !== undefined) return before === after;
  return !isTurnTrigger(next);
}

/** A response is a turn's rows, so it continues exactly as the turn does. */
export const continuesResponse = continuesTurn;

/** Whether a turn ends between two rows that are both there. */
export function isTurnBoundary(previous: Neighbour, next: Neighbour): boolean {
  return previous != null && next != null && !continuesTurn(previous, next);
}

/** Whether `row` opens a turn, given the row before it (none at the start). */
export function startsNewTurn(row: StreamItem, previous: Neighbour): boolean {
  return previous == null || !continuesTurn(previous, row);
}
