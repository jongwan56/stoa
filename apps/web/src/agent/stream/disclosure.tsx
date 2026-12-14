import type { TriggerEdge } from "@stoa/agent-core/stream-viewport";
import { createContext, readContext } from "@stoa/view";

/**
 * Runs `apply`, a change that opens or closes part of a conversation row, so that the row keeps
 * its place on screen: the conversation holds the row's top (or `triggerEdge`) where the reader
 * pressed it while the row grows or shrinks below.
 */
export type RowHold = (apply: () => void, hint?: { triggerEdge?: TriggerEdge }) => void;

const applyNow: RowHold = (apply) => apply();

/** The hold of the row a view is drawn in, which the conversation gives each row. */
export const DisclosureHolding = createContext<RowHold>(applyNow, "disclosure-hold");

export function disclosureHold(): RowHold {
  return readContext(DisclosureHolding);
}
