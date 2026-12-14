import { MIN_TOUCH_TARGET, sizeByBreakpoint } from "@stoa/agent-core/controls-layout";
import { breakpoint } from "@stoa/agent-core/styles/breakpoints";

/** The Pane toolbar's height by breakpoint. */
export const PANE_TOOLBAR_HEIGHT = sizeByBreakpoint({ touch: MIN_TOUCH_TARGET, pointer: 36 });
/** Narrower than this, in px, the Composer lays its controls out for a narrow column. */
export const NARROW_COMPOSER_WIDTH = 500;
/** The least height of the Composer's input area outside full screen, in px. */
export const COMPOSER_MIN_HEIGHT = 75;

/** Whether the window is phone-narrow; read in a view, it is followed reactively. */
export function isNarrowWindow(): boolean {
  const size = breakpoint();
  return size === "xs" || size === "sm";
}
