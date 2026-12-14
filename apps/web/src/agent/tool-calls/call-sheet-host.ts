import { createContext, readContext } from "@stoa/view";
import type { CallSheet } from "./sheet";

/** The tool call sheet of a conversation, which its rows open on compact screens. */
export const CallSheets = createContext<CallSheet | null>(null, "call-sheet");

/** The sheet of the conversation a tool call's row is in. */
export function callSheet(): CallSheet {
  const sheet = readContext(CallSheets);
  if (!sheet) throw new Error("A tool call's sheet belongs to a conversation");
  return sheet;
}
