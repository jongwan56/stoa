import { mediaQuery } from "./ui/media";

export const COMPACT_LAYOUT_QUERY = "(width < 1024px)";

/** Whether the compact (phone and narrow foldable) layout applies, for views. */
export function compactLayout() {
  return mediaQuery(COMPACT_LAYOUT_QUERY)();
}
