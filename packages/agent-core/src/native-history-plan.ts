/**
 * The pages of its agent's record a Pane asks the Host for. A page holds whole turns, so a turn is
 * never cut between two pages, and at most `HISTORY_PAGE_ROWS` rows unless a turn needs more. The
 * fields are the Host's names for a history request.
 */
import type { TimelinePosition } from "./transcript-types";

/** How many rows a page asks for. */
export const HISTORY_PAGE_ROWS = 40;

/** The newest rows of the record. */
export const newestPage = () =>
  ({ direction: "tail", limit: HISTORY_PAGE_ROWS, wholeTurns: true }) as const;

/** The rows just before the row at `cursor`, oldest of what the Pane holds. */
export const pageBefore = (cursor: TimelinePosition) =>
  ({ direction: "before", cursor, limit: HISTORY_PAGE_ROWS, wholeTurns: true }) as const;

/**
 * The rows around the row at `position`, which a jump to a prompt the Pane does not hold reads:
 * about half a page on either side, merged with the rows the Pane holds rather than replacing them.
 */
export function pageAround({ epoch, seq }: TimelinePosition) {
  const end = seq + Math.floor(HISTORY_PAGE_ROWS / 2) + 1;
  return { ...pageBefore({ epoch, seq: end }), mergeWindow: true } as const;
}
