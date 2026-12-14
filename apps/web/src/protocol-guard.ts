import { type Accessor, signal } from "@stoa/view";
import { language, text } from "@/i18n/text";
import { PROTOCOL_MAJOR } from "./generated/protocol";

const PROTOCOL_HEADER = "X-Stoa-Protocol";
const PROTOCOL = String(PROTOCOL_MAJOR);
const locked = signal(false);
const closing = new Set<() => void>();

/** Once a page learns the Server speaks another protocol major, it stays locked until it is
 * reloaded. A newer Web of the same major does not lock it; the update action offers that Web. */
export const reloadRequired: Accessor<boolean> = locked;

export class WebReloadRequired extends Error {
  constructor() {
    super(text("versions.reloadRequired"));
  }
}

export function requireCompatibleServer() {
  if (locked.peek()) throw new WebReloadRequired();
}

function lock() {
  if (locked.peek()) return;
  locked.set(true);
  for (const close of closing) close();
  closing.clear();
}

/** Stop a physical relay when the page can no longer send protected input. */
export function closeOnReloadRequired(close: () => void) {
  closing.add(close);
  return () => closing.delete(close);
}

export function observeServerProtocol(value: string | null | undefined) {
  if (value != null && value !== PROTOCOL) lock();
}

export function markRelayProtocol(url: URL) {
  url.searchParams.set("protocol", PROTOCOL);
}

/** All fetches to the Stoa API observe the response, including reads available to guests, and
 * ask the Server to answer in this device's language, which may differ from the browser's. */
export async function serverFetch(path: string, init?: RequestInit) {
  const method = init?.method?.toUpperCase();
  const headers = new Headers(init?.headers);
  headers.set("Accept-Language", language);
  if (method === "POST" || method === "PUT" || method === "DELETE") {
    requireCompatibleServer();
    headers.set(PROTOCOL_HEADER, PROTOCOL);
  }
  // biome-ignore lint/style/noRestrictedGlobals: the one fetch every Stoa API request goes through.
  const response = await fetch(path, { ...init, headers });
  observeServerProtocol(response.headers.get(PROTOCOL_HEADER));
  if (response.status === 409) {
    const body = await response
      .clone()
      .json()
      .catch(() => null);
    if (body?.code === "reload_required") lock();
  }
  return response;
}
