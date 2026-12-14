/** Shared dimensions for the Web Pane and its controls. Colors come from the application's CSS. */

/** How wide the conversation's column grows, in px, unless the settings choose a width. */
export const READING_WIDTH = 820;
export const ICON_STROKE_WIDTH = 1.75;

export const SPACING = {
  1: 4,
  1.5: 8,
  2: 8,
  3: 12,
  4: 16,
  6: 24,
  8: 32,
} as const;

export const ICON_SIZE = { xs: 12, sm: 14, md: 16, lg: 20 } as const;

/**
 * The marks an Agent's state puts by its name or on its icon, in px: the state dot, the dot with
 * the 1px edge that keeps it apart from an icon, and the warning circle.
 */
export const STATE_MARK = { dot: 6, edgedDot: 8, alert: 12 } as const;
