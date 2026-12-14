import { onCleanup } from "@stoa/view";

const SHARE_PANE_EVENT = "stoa-share-pane";

/** Opens the share dialog of an Agent Pane, from whichever menu asked. */
export function requestPaneShare(paneId: string) {
  window.dispatchEvent(new CustomEvent(SHARE_PANE_EVENT, { detail: { paneId } }));
}

/** Hears the Panes asked to be shared for as long as the current scope lives. */
export function paneShareRequests(onRequest: (paneId: string) => void) {
  const listener = (event: Event) => {
    const paneId = (event as CustomEvent<{ paneId?: unknown }>).detail?.paneId;
    if (typeof paneId === "string") onRequest(paneId);
  };
  window.addEventListener(SHARE_PANE_EVENT, listener);
  onCleanup(() => window.removeEventListener(SHARE_PANE_EVENT, listener));
}
