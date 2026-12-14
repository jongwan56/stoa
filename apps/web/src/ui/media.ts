import { type Accessor, signal } from "@stoa/view";

const queries = new Map<string, { source: typeof window.matchMedia; matches: Accessor<boolean> }>();

/** Whether a media query matches, kept current for as long as the page lives. */
export function mediaQuery(query: string): Accessor<boolean> {
  const source = typeof window === "undefined" ? undefined : window.matchMedia;
  let entry = queries.get(query);
  // A page that replaces `matchMedia` (a test stubbing the screen) is watched afresh.
  if (!entry || entry.source !== source) {
    const media = source ? window.matchMedia(query) : null;
    const matches = signal(media?.matches ?? false);
    media?.addEventListener("change", () => matches.set(window.matchMedia(query).matches));
    entry = { source: source as typeof window.matchMedia, matches };
    queries.set(query, entry);
  }
  return entry.matches;
}
