/**
 * What assistive technology hears about a drag: the instructions a draggable handle is described
 * by and a live region that announces picking up, moving over, dropping and cancelling. The
 * sortable list or Pane canvas inserts both after its own content, as a drag-and-drop context did.
 */

export const DEFAULT_DRAG_INSTRUCTIONS = `
    To pick up a draggable item, press the space bar.
    While dragging, use the arrow keys to move the item.
    Press space again to drop the item in its new position, or press escape to cancel.
  `;

export interface DragAnnouncements {
  start(active: string): string;
  over(active: string, over: string | null): string;
  end(active: string, over: string | null): string;
  cancel(active: string): string;
}

export const defaultDragAnnouncements: DragAnnouncements = {
  start: (active) => `Picked up draggable item ${active}.`,
  over: (active, over) =>
    over
      ? `Draggable item ${active} was moved over droppable area ${over}.`
      : `Draggable item ${active} is no longer over a droppable area.`,
  end: (active, over) =>
    over
      ? `Draggable item ${active} was dropped over droppable area ${over}`
      : `Draggable item ${active} was dropped.`,
  cancel: (active) => `Dragging was cancelled. Draggable item ${active} was dropped.`,
};

const counters = new Map<string, number>();
function uniqueId(prefix: string): string {
  const next = counters.get(prefix) ?? 0;
  counters.set(prefix, next + 1);
  return `${prefix}-${next}`;
}

export interface DragAccessibility {
  /** The id of the instructions, for a handle's `aria-describedby`. */
  describedById: string;
  announce(message: string): void;
  announcements: DragAnnouncements;
  /** The instructions and the live region, to insert after the draggable content. */
  nodes: readonly Node[];
}

/** Makes the instructions and the live region for one list or canvas. */
export function dragAccessibility(
  instructions = DEFAULT_DRAG_INSTRUCTIONS,
  announcements = defaultDragAnnouncements,
): DragAccessibility {
  const describedById = uniqueId("DndDescribedBy");
  const hidden = document.createElement("div");
  hidden.id = describedById;
  hidden.style.display = "none";
  hidden.textContent = instructions;
  const live = document.createElement("div");
  live.id = uniqueId("DndLiveRegion");
  live.setAttribute(
    "style",
    "position: fixed; top: 0px; left: 0px; width: 1px; height: 1px; margin: -1px; border: 0px; padding: 0px; overflow: hidden; clip: rect(0px, 0px, 0px, 0px); clip-path: inset(100%); white-space: nowrap;",
  );
  live.setAttribute("role", "status");
  live.setAttribute("aria-live", "assertive");
  live.setAttribute("aria-atomic", "true");
  return {
    nodes: [hidden, live],
    describedById,
    announcements,
    announce(message) {
      if (live.textContent !== message) live.textContent = message;
    },
  };
}
