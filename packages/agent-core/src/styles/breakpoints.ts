import { signal } from "@stoa/view/reactive";

/** The window width, in CSS pixels, from which each breakpoint applies. */
export const BREAKPOINTS = {
  xs: 0,
  sm: 576,
  md: 600,
  lg: 992,
  xl: 1200,
} as const;

export type Breakpoint = keyof typeof BREAKPOINTS;

/** The widest breakpoint whose `(min-width)` query matches; none without a window. */
const current = signal<Breakpoint | undefined>(undefined);

if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
  const queries = (Object.entries(BREAKPOINTS) as [Breakpoint, number][])
    .sort(([, a], [, b]) => b - a)
    .map(([name, width]) => ({ name, query: window.matchMedia(`(min-width: ${width}px)`) }));
  const matched = new Map(queries.map(({ name, query }) => [name, query.matches]));
  const widest = () => queries.find(({ name }) => matched.get(name))?.name;
  for (const { name, query } of queries)
    query.addEventListener("change", (event) => {
      matched.set(name, event.matches);
      current.set(widest());
    });
  current.set(widest());
}

/** The current breakpoint; read in a view, it follows the window across breakpoints. */
export function breakpoint(): Breakpoint | undefined {
  return current();
}
