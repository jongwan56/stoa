/**
 * How the Composer decides what a send, an Enter or an open keyboard does. Pure: the Composer's
 * view asks with what it knows at the moment.
 */
import type { SendKey, SendWhileBusy } from "./pane-settings";

/** What a send does with the prompt: hand it to the agent now, or keep it in the local queue. */
export type SendCommand = "queue" | "send";

/**
 * The send behavior that applies now. A queued prompt would wait behind a question or approval the
 * agent is blocked on, so while one is pending a `queue` preference interrupts instead.
 */
export function effectiveSendBehavior(preference: SendWhileBusy, permissionPending: boolean) {
  if (preference === "queue" && permissionPending) return "interrupt";
  return preference;
}

/**
 * The Composer's send (Enter, the send disc) and its other send (Mod+Enter, a long press). Only a
 * running turn with a queue to put prompts in has another: the queue when sending goes to the
 * agent, and sending when the default is to queue.
 */
export function sendCommands(input: {
  behavior: SendWhileBusy;
  running: boolean;
  canQueue: boolean;
}): { primary: SendCommand; alternate: SendCommand | null } {
  if (!input.running || !input.canQueue) return { primary: "send", alternate: null };
  if (input.behavior === "queue") return { primary: "queue", alternate: "send" };
  return { primary: "send", alternate: "queue" };
}

export interface EnterPress {
  /** Whether Enter sends at all: not on a phone-sized layout, where it adds a line. */
  sendsOnEnter: boolean;
  shortcut: SendKey;
  /** Whether the Composer has another send to offer now. */
  hasAlternate: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
}

/**
 * Which send an Enter in the field makes, or null when it adds a line. Shift always adds one. With
 * the `enter` shortcut Enter sends and Mod+Enter makes the other send; with `mod-enter` only
 * Mod+Enter sends.
 */
export function enterSend(press: EnterPress): "primary" | "alternate" | null {
  const mod = press.metaKey || press.ctrlKey;
  if (!press.sendsOnEnter || press.shiftKey) return null;
  if (press.shortcut === "mod-enter") return mod ? "primary" : null;
  return mod && press.hasAlternate ? "alternate" : "primary";
}

/**
 * Whether an Enter came from an on-screen keyboard: such a keyboard reports no physical key
 * (`code` is empty). Only a screen without a fine pointer asks, so a desktop page that forges a
 * key event still sends.
 */
export function typedOnScreen(event: { code?: string }, finePointer: boolean): boolean {
  if (finePointer) return false;
  return !event.code;
}

/** Whether the inline Composer folds its toolbar under the field: while a keyboard is up. */
export function foldsToolbar(input: { keyboardOpen: boolean; fullscreen: boolean }): boolean {
  return input.keyboardOpen && !input.fullscreen;
}

/**
 * How far a ghost glyph button moves its frame outward so the glyph's drawn edge (unit 22 of the
 * 24-unit Lucide box) lines up with the text rail. Negative: towards the edge.
 */
export function glyphRailOffset(controlSize: number, glyphSize: number): number {
  const inkFromCentre = (glyphSize * 10) / 24;
  return inkFromCentre - controlSize / 2;
}

/** `selection` held within a text of `length` characters, its start never after its end. */
export function clampSelection(
  selection: { start: number; end: number },
  length: number,
): { start: number; end: number } {
  const end = Math.min(Math.max(selection.end, 0), length);
  return { start: Math.min(Math.max(selection.start, 0), end), end };
}
