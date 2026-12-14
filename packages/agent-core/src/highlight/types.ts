import type { lightHighlightColors } from "./colors.js";

export type HighlightStyle = keyof typeof lightHighlightColors;
export type HighlightToken = { text: string; style: HighlightStyle | null };
