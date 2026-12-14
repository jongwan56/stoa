import { signal } from "@stoa/view/reactive";

/** Whether the user is looking at the app: its page is visible and has the focus. */
function lookedAt(): boolean {
  if (typeof document === "undefined") return true;
  return document.visibilityState === "visible" && (document.hasFocus?.() ?? true);
}

const EVENTS = ["visibilitychange", "focus", "blur"] as const;
const followers = new Set<() => void>();
const tellFollowers = () => {
  for (const follower of [...followers]) follower();
};
/** The page's own target for each event: the document for its visibility, the window for focus. */
const targetOf = (event: (typeof EVENTS)[number]) =>
  event === "visibilitychange" ? document : window;

/** Calls `follower` whenever the page is shown, hidden, focused or left; returns the stop. */
function follow(follower: () => void): () => void {
  if (typeof document === "undefined") return () => undefined;
  if (followers.size === 0)
    for (const event of EVENTS) targetOf(event).addEventListener(event, tellFollowers);
  followers.add(follower);
  return () => {
    followers.delete(follower);
    if (followers.size > 0) return;
    for (const event of EVENTS) targetOf(event).removeEventListener(event, tellFollowers);
  };
}

let looking: (() => boolean) | undefined;

/**
 * Whether the user is looking at the app, for views: its page is visible and has the focus.
 * Followed from the first read for the page's lifetime.
 */
export function appActivelyVisible(): boolean {
  if (!looking) {
    const now = signal(lookedAt());
    follow(() => now.set(lookedAt()));
    looking = now;
  }
  return looking();
}
