/**
 * Routing the Pane's shortcuts to what answers them. A shortcut names an action; whatever can do it
 * (the Composer) adds a handler for its actions at a priority. An action goes to its handlers from
 * the highest priority down, the newest first among equals, skipping those not active now, until
 * one takes it.
 */

/** The actions the Pane's shortcuts ask for. */
export type ShortcutActionId = "message-input.focus";

export interface ShortcutAction {
  id: ShortcutActionId;
}

export interface ShortcutHandler {
  /** Names the handler; adding one under the same id replaces it. */
  id: string;
  actions: readonly ShortcutActionId[];
  priority: number;
  /** Whether it answers now; it is skipped while this is false. */
  active?(): boolean;
  /** Does the action; false when it did not and the next handler should be offered it. */
  take(action: ShortcutAction): boolean;
}

export interface ShortcutRouter {
  /** Adds `handler`; the returned function removes it (and not a later one with its id). */
  add(handler: ShortcutHandler): () => void;
  /** Offers `action` to its handlers; whether one took it. */
  run(action: ShortcutAction): boolean;
}

export function createShortcutRouter(): ShortcutRouter {
  /** The handlers, newest first. */
  let handlers: ShortcutHandler[] = [];

  return {
    add(handler) {
      handlers = [handler, ...handlers.filter(({ id }) => id !== handler.id)];
      return () => {
        handlers = handlers.filter((each) => each !== handler);
      };
    },
    run(action) {
      const offered = handlers
        .filter((handler) => handler.actions.includes(action.id))
        .sort((a, b) => b.priority - a.priority);
      return offered.some((handler) => handler.active?.() !== false && handler.take(action));
    },
  };
}
