/**
 * Whether the surface a view sits on is the one shown. A retained Tab that is not active stays in
 * the DOM; its popups close and its tooltips stay away.
 */
import { type Accessor, createContext, readContext } from "@stoa/view";

export const SurfaceActivity = createContext<Accessor<boolean>>(() => true, "surface-activity");

export function surfaceActive(): Accessor<boolean> {
  return readContext(SurfaceActivity);
}
