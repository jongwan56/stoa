/**
 * What the Web conversation's scrolling list promises the rest of the Pane: how it is asked to
 * return to the end, to keep a row in place while a disclosure in it opens, and to bring a message
 * into view. The list itself is the Web app's (`conversation/viewport`).
 */
import { continuesResponse } from "@stoa/agent-core/agent-stream/turn-membership";
import type { StreamItem } from "@stoa/agent-core/transcript";

/** Whether the conversation opens for the first time on this route, or is come back to. */
export type EntryReason = "initial-entry" | "resume";

/** Opening a conversation from a route; a new `requestKey` asks again, even for the same agent. */
export interface ConversationEntry {
  reason: EntryReason;
  agentId: string;
  requestKey: string;
}

/** Why something in the Pane sends the reader to the conversation's end. */
export type EndReason = "jump-to-bottom" | "message-sent" | "rewind";

/**
 * Where a find match inside a message sits. The caller already found it in a drawn row, so it, not
 * the list, decides where the list settles; `top` gives null once that row is gone.
 */
export interface MatchLanding {
  signal: AbortSignal;
  top(): number | null;
}

/**
 * Which edge of its row a disclosure's trigger is on. A header opens content below it; a "show
 * more" under the content it opens sits at the bottom.
 */
export type TriggerEdge = "top" | "bottom";

export interface ConversationList {
  /** Gives the keyboard back to the list. */
  focus(): void;
  scrollToBottom(reason?: EndReason): void;
  /** The space the list has is about to change: keep the end in view if it is. */
  keepEnd(): void;
  /**
   * Applies a disclosure's change so the edge of row `rowId` its trigger is on stays where it is
   * on screen. The list stops following output, and follows again if the change leaves it at the
   * end.
   */
  holdRow(rowId: string, apply: () => void, edge: TriggerEdge): void;
  /** Brings a message to the top of the list, or the match `landing` places. */
  showMessage(messageId: string, landing?: MatchLanding): void;
}

/**
 * The words of the response that row `last` ends: its answer rows, joined by blank lines, back to
 * where the response began.
 */
export function assistantResponseText(rows: readonly StreamItem[], last: number): string {
  let first = last;
  while (first > 0) {
    const before = rows[first - 1];
    const row = rows[first];
    if (!before || !row || !continuesResponse(before, row)) break;
    first--;
  }
  return rows
    .slice(first, last + 1)
    .flatMap((row) => (row.kind === "assistant_message" ? [row.text] : []))
    .join("\n\n");
}
