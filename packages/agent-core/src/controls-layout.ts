/**
 * How big the Pane's controls are. They grow to touch targets on a touch screen and in a compact
 * layout, and stay pointer-sized otherwise.
 */
import { ICON_SIZE } from "./ui-tokens";
import { primaryPointerIsTouch } from "./web-pointer";

/** What the controls are sized for: a finger, or a mouse or trackpad. */
export type ControlFit = "touch" | "pointer";
type PerFit<T> = Readonly<Record<ControlFit, T>>;

/** The least height in px of a control a finger presses. */
export const MIN_TOUCH_TARGET = 44;

const touchScreen = primaryPointerIsTouch();

export function controlFit(compact: boolean): ControlFit {
  return touchScreen || compact ? "touch" : "pointer";
}

/** A size by breakpoint: the touch size below `md`, and from `md` the one the screen calls for. */
export function sizeByBreakpoint(size: PerFit<number>, touch = touchScreen) {
  return { xs: size.touch, md: touch ? size.touch : size.pointer };
}

/** How tall a row's controls are: `sm` in dense lists, `md` elsewhere. */
export type RowSize = "sm" | "md";

const ROW_HEIGHTS: PerFit<Record<RowSize, number>> = {
  touch: { sm: 32, md: MIN_TOUCH_TARGET },
  pointer: { sm: 28, md: 32 },
};

export function rowHeight(size: RowSize, compact: boolean): number {
  return ROW_HEIGHTS[controlFit(compact)][size];
}

/** The Composer toolbar: its controls' height, its round buttons' discs, and the space between. */
export const TOOLBAR_HEIGHTS: PerFit<number> = { touch: MIN_TOUCH_TARGET, pointer: 28 };
export const TOOLBAR_DISCS: PerFit<number> = { touch: 36, pointer: 28 };
export const TOOLBAR_SPACING: PerFit<number> = { touch: 0, pointer: 4 };
/** The room either side of a toolbar control's words. */
export const TOOLBAR_LABEL_INSET = 8;
/** A toolbar icon, as in a disc. */
export const TOOLBAR_ICONS: PerFit<number> = { touch: 20, pointer: ICON_SIZE.md };

/** How a toolbar control draws a glyph: its size, and in the text's color or muted. */
export type GlyphStyle = { size: number; tone: "foreground" | "muted" };
export type ToolbarGlyphStyles = { icon: GlyphStyle; label: GlyphStyle };

/** For touch a control's icon takes the text's color; beside a pointer every glyph is muted. */
const GLYPH_STYLES: PerFit<ToolbarGlyphStyles> = {
  touch: {
    icon: { size: TOOLBAR_ICONS.touch, tone: "foreground" },
    label: { size: TOOLBAR_ICONS.touch, tone: "muted" },
  },
  pointer: {
    icon: { size: TOOLBAR_ICONS.pointer, tone: "muted" },
    label: { size: TOOLBAR_ICONS.pointer, tone: "muted" },
  },
};

export function toolbarGlyphs(fit: ControlFit): ToolbarGlyphStyles {
  return GLYPH_STYLES[fit];
}

/** A progress ring in the toolbar: its diameter and stroke, in px. */
export type RingSize = { size: number; strokeWidth: number };

export const TOOLBAR_RING_SIZES: PerFit<RingSize> = {
  touch: { size: 18, strokeWidth: 2 },
  pointer: { size: ICON_SIZE.md, strokeWidth: 2 },
};
