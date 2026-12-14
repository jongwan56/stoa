/**
 * Where in the Pane a key was pressed, for the shortcuts that apply there: a terminal, the
 * Composer's field, another field, or anywhere else.
 */
export type FocusArea = "terminal" | "message-input" | "editable" | "other";

/** The area of a key aimed at `target`, judged from the target, its parent and the focused element. */
export function focusAreaOf(target: EventTarget | null): FocusArea {
  const isNode = typeof Node !== "undefined" && target instanceof Node;
  const candidates = [
    typeof Element !== "undefined" && target instanceof Element ? target : null,
    isNode ? target.parentElement : null,
    typeof document !== "undefined" ? document.activeElement : null,
  ].filter((element): element is Element => element !== null);
  const within = (selector: string) => candidates.some((element) => element.closest(selector));

  if (within("[data-testid='terminal-surface'], .xterm")) return "terminal";
  if (within("[data-testid='message-input-root']")) return "message-input";
  const editable = (element: Element) =>
    (element as HTMLElement).isContentEditable || element.matches("input, textarea, select");
  return candidates.some(editable) ? "editable" : "other";
}
