import { Capacitor } from "@capacitor/core";

export const RESUME_CONNECT_DEADLINE_MS = 2_500;
export const RESUME_CONNECT_WINDOW_MS = 30_000;

/** After Android returns to the foreground, a new connection's handshake can go unanswered for
 * seconds while existing connections keep working, and the OS repeats it ever further apart.
 * For a while after the return, an attempt that has not opened within the short deadline is
 * abandoned so a fresh one starts at once. The first successful connection ends the window. */
export class ResumeConnectWindow {
  private until = Number.NEGATIVE_INFINITY;
  /** On a network the browser estimates as slow, an attempt can need longer than the short
   * deadline, so the window does not start. */
  start() {
    const network = (navigator as Navigator & { connection?: { effectiveType?: string } })
      .connection?.effectiveType;
    if (network && network !== "4g") return;
    this.until = performance.now() + RESUME_CONNECT_WINDOW_MS;
  }
  end() {
    this.until = Number.NEGATIVE_INFINITY;
  }
  /** The open deadline of an attempt starting now, or null outside the window. */
  deadline() {
    return performance.now() < this.until ? RESUME_CONNECT_DEADLINE_MS : null;
  }
}

/** What made a watcher report: the app's foreground state, or the browser's network events. */
export type ActivityCause = "lifecycle" | "network";

/** Android can report native activity and document visibility in either order. Wait for both
 * before reconnecting, and coalesce their duplicate wake events into one transition. Other
 * clients keep their background connections.
 *
 * The network state never gates connections: a WebView can keep reporting offline after Android
 * returns network access to the foreground app, and a missed `online` event must not strand
 * every connection. `online` and `offline` are reported as `network` hints instead, so a return
 * reconnects at once and a waiting operation can pause its own timer. */
export function watchConnectionActivity(changed: (active: boolean, cause: ActivityCause) => void) {
  const android = Capacitor.isNativePlatform() && Capacitor.getPlatform() === "android";
  let nativeActive = true;
  const available = () => !android || (nativeActive && document.visibilityState !== "hidden");
  let active = available();
  const update = () => {
    const next = available();
    if (next === active) return;
    active = next;
    changed(active, "lifecycle");
  };
  const lifecycle = (event: Event) => {
    nativeActive = (event as CustomEvent<{ isActive: boolean }>).detail.isActive;
    update();
  };
  const network = () => changed(active, "network");
  if (android) {
    document.addEventListener("visibilitychange", update);
    window.addEventListener("stoa-native-lifecycle", lifecycle);
    window.addEventListener("focus", update);
  }
  window.addEventListener("online", network);
  window.addEventListener("offline", network);
  return {
    /** Activity follows the Android app lifecycle, so a return to active is a foreground resume. */
    android,
    get active() {
      return active;
    },
    /** The browser's current network estimate; a hint, never a reason to stop connecting. */
    get online() {
      return navigator.onLine !== false;
    },
    dispose() {
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("stoa-native-lifecycle", lifecycle);
      window.removeEventListener("focus", update);
      window.removeEventListener("online", network);
      window.removeEventListener("offline", network);
    },
  };
}
