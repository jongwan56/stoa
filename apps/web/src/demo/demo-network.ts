/**
 * Keeps the static demo off the network: the page's own files (under its base) load as usual, the
 * few Server reads the shell makes at rest get empty answers, and every other request to a Server,
 * a Host or another site is refused in the page with the demo notice. `window.stoaDemo.requests` lists what
 * was answered or refused, for the demo's browser test.
 */
import { text } from "./demo-text";

interface DemoRequest {
  url: string;
  outcome: "answered" | "refused";
}

declare global {
  interface Window {
    stoaDemo?: { requests: DemoRequest[] };
  }
}

/** Server reads the shell makes on its own, with the answer an empty account gets. */
const EMPTY_READS: Record<string, unknown> = {
  "/api/identities": [],
};

/** The demo's own files: same-origin addresses under its base, other than a Server's API or
 * sockets. Anything else on the origin, such as another project's site beside a GitHub Pages
 * project site, is not the demo's. */
function ownFile(url: URL, path: string | null) {
  return (
    url.origin === window.location.origin &&
    url.pathname.startsWith(import.meta.env.BASE_URL) &&
    !path
  );
}

function apiPath(url: URL) {
  if (url.origin !== window.location.origin) return null;
  const base = import.meta.env.BASE_URL;
  const path = url.pathname.startsWith(base) ? `/${url.pathname.slice(base.length)}` : url.pathname;
  return path.startsWith("/api/") || path.startsWith("/ws/") ? path : null;
}

export function installDemoNetwork() {
  const requests: DemoRequest[] = [];
  window.stoaDemo = { requests };
  const notice = () => text("demo.notice.hostRequired");
  const refuse = (url: string) => {
    requests.push({ url, outcome: "refused" });
    return new Error(notice());
  };

  const pageFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    const path = apiPath(url);
    if (ownFile(url, path)) return pageFetch(input, init);
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    if (path && method === "GET" && path in EMPTY_READS) {
      requests.push({ url: url.href, outcome: "answered" });
      return Response.json(EMPTY_READS[path]);
    }
    if (!path) throw refuse(url.href);
    requests.push({ url: url.href, outcome: "refused" });
    // The Server's error body, so the shell shows the notice where it shows a Server's refusal.
    return Response.json({ code: "demo", message: notice() }, { status: 400 });
  };

  // A socket that is refused before it opens, as one to an unreachable Server is.
  window.WebSocket = class extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readyState = 0;
    bufferedAmount = 0;
    binaryType = "blob";
    onerror: ((event: Event) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    constructor(readonly url: string | URL) {
      super();
      refuse(String(url));
      setTimeout(() => {
        this.readyState = 3;
        const error = new Event("error");
        this.dispatchEvent(error);
        this.onerror?.(error);
        const close = new CloseEvent("close", { code: 1006 });
        this.dispatchEvent(close);
        this.onclose?.(close);
      }, 0);
    }
    send() {}
    close() {}
  } as unknown as typeof WebSocket;
  window.EventSource = class {
    constructor(url: string | URL) {
      throw refuse(String(url));
    }
  } as unknown as typeof EventSource;
  navigator.sendBeacon = (url) => {
    refuse(String(url));
    return false;
  };
}
