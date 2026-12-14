/**
 * Keeping the conversation's end in view while output arrives: where the list stands against its
 * end, and the jump there (now, and once more on the next frame for what lays out late).
 */

type Extent = Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">;

/** How far below the visible part the list goes on, ignoring trailing tile-alignment slack. */
function below(box: Extent, tailSlack = 0): number {
  return box.scrollHeight - tailSlack - box.clientHeight - box.scrollTop;
}

/** Whether the reader is within `slack` px of the end; a list not laid out counts as at its end. */
export function isNearEnd(box: Extent | null, slack = 64, tailSlack = 0): boolean {
  if (!box) return true;
  const { scrollTop, scrollHeight, clientHeight } = box;
  if (!Number.isFinite(scrollTop + scrollHeight + clientHeight)) return true;
  return below(box, tailSlack) <= slack;
}

/** At the end, give or take a rounded pixel. */
export function isAtEnd(box: Extent, tailSlack = 0): boolean {
  return isNearEnd(box, 1, tailSlack);
}

/** Whether the list has a size yet (a hidden one does not). */
export function isLaidOut(box: Pick<HTMLElement, "clientHeight" | "scrollHeight">): boolean {
  return box.scrollHeight > 0 && box.clientHeight > 0;
}

/** The sizes whose change means the list's layout changed. */
export function boxSizes(box: HTMLElement): readonly number[] {
  return [box.clientWidth, box.clientHeight, box.scrollWidth, box.scrollHeight];
}

export function sameValues(a: readonly unknown[] | undefined, b: readonly unknown[]): boolean {
  return a !== undefined && a.length === b.length && a.every((value, index) => value === b[index]);
}

export interface OutputFollow {
  /** Goes to the end now, if the list can and is not past its end already. */
  jump(): void;
  /** Goes to the end on the next frame, if the list still follows output then. */
  later(): void;
  /** Goes now and once more on the next frame. */
  settle(): void;
  /** Drops a jump waiting for the next frame. */
  cancel(): void;
}

export function createOutputFollow(input: {
  list(): HTMLElement | null;
  shown(): boolean;
  following(): boolean;
  tailSlack?(): number;
  /** The list moved to its end. */
  moved(list: HTMLElement): void;
}): OutputFollow {
  let frame: number | undefined;
  const cancel = () => {
    if (frame === undefined) return;
    cancelAnimationFrame(frame);
    frame = undefined;
  };
  const slack = () => input.tailSlack?.() ?? 0;
  // A list scrolled past its end (an elastic overscroll) is left to come back by itself.
  const overscrolled = (box: HTMLElement) => below(box, slack()) < -2;
  const jump = () => {
    const box = input.list();
    if (!box || !input.shown() || !isLaidOut(box) || overscrolled(box)) return;
    const extra = slack();
    const target =
      extra > 0 ? Math.max(0, box.scrollHeight - extra - box.clientHeight) : box.scrollHeight;
    box.scrollTo({ top: target, behavior: "auto" });
    input.moved(box);
  };
  const later = () => {
    const box = input.list();
    if (frame !== undefined || !input.shown() || (box && overscrolled(box))) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      if (input.following()) jump();
    });
  };
  return {
    jump,
    later,
    cancel,
    settle() {
      cancel();
      jump();
      later();
    },
  };
}
