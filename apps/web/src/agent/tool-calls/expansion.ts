import type { CallDisclosure } from "@stoa/agent-core/call-disclosure";
import { type Accessor, createContext, readContext } from "@stoa/view";

/**
 * The conversation's tool call disclosure, for the rows that draw its calls. It is read through an
 * accessor, as a conversation that turns to another agent takes a new one.
 */
export const CallDisclosures = createContext<Accessor<CallDisclosure> | null>(
  null,
  "call-disclosure",
);

/** The disclosure of the conversation a call's row is in. */
export function callDisclosure(): Accessor<CallDisclosure> {
  const disclosure = readContext(CallDisclosures);
  if (!disclosure) throw new Error("A tool call's disclosure belongs to a conversation");
  return disclosure;
}
