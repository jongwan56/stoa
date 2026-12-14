/**
 * Where a fork of the agent's own session starts. Forking from a finished turn copies the session
 * up to that turn's answer, which the Host finds by the answer's place in its timeline (when it
 * can fork at a timeline position) or by the message ID the agent gave the answer. An answer with
 * neither cannot be forked from.
 */
import type { StreamItem, TimelinePosition } from "./transcript";

/** Where the fork opens: a Tab beside this Pane, or a workspace of its own. */
export type ForkTarget = "tab" | "workspace";

/** The answer a fork copies the session up to, in the Host's fields: one or both of its IDs. */
export type ForkBoundary =
  | { boundaryCursor: TimelinePosition; boundaryMessageId?: string }
  | { boundaryCursor?: undefined; boundaryMessageId: string };

/**
 * The boundary at the answer `rows[index]`, from that answer alone. Its timeline position counts
 * only where the Host forks at positions (`atPositions`); a row that is not an answer has none.
 */
export function forkBoundaryAt(
  rows: readonly StreamItem[],
  index: number,
  atPositions: boolean,
): ForkBoundary | undefined {
  const answer = rows[index];
  if (answer?.kind !== "assistant_message") return undefined;
  const boundary: Partial<ForkBoundary> = {};
  if (atPositions && answer.timelineCursor) boundary.boundaryCursor = answer.timelineCursor;
  if (answer.messageId) boundary.boundaryMessageId = answer.messageId;
  return boundary.boundaryCursor || boundary.boundaryMessageId
    ? (boundary as ForkBoundary)
    : undefined;
}
