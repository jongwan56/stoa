// Like macOS overlay scrollbars, the thumb is hidden at rest. Scrolling, pointing at it or dragging
// it shows the thumb, which fades out once the last of these has been idle for the delay.
export const OVERLAY_SCROLLBAR_HIDE_DELAY_MS = 1000;
export const OVERLAY_SCROLLBAR_FADE_IN_MS = 80;
export const OVERLAY_SCROLLBAR_FADE_OUT_MS = 200;

export interface OverlayScrollbarScrollSample {
  offset: number;
  viewportSize: number;
  contentSize: number;
}

/**
 * Compares a scroll event with the previous scroll event. A list that follows streamed output only
 * moves after its content grew or its viewport shrank, so those offset changes arrive with a new
 * size. A user scroll moves the offset while both sizes stay the same. Resize notifications must
 * not update `previous`: they can record the growth before the list scrolls to the new bottom.
 * The first scroll event only sets the baseline, so opening a list at its end shows nothing.
 */
export function isUserScroll(
  previous: OverlayScrollbarScrollSample | null,
  next: OverlayScrollbarScrollSample,
): boolean {
  return (
    previous !== null &&
    next.offset !== previous.offset &&
    next.contentSize === previous.contentSize &&
    next.viewportSize === previous.viewportSize
  );
}
