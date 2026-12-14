import { DRAFT_OWNER, draftStoreName } from "@stoa/agent-core/draft-owner";
import { DEVICE_KEY_DATABASE, LOGOUT_KEY_CLEANUP } from "./e2e/key-store";
/** The rail width chosen for this screen. */
export const SIDEBAR_WIDTH_KEY = "stoa.sidebar.width";
/** The docked conversation panel width chosen for this screen. */
export const CONVERSATION_WIDTH_KEY = "stoa.conversation.width";
/** Which Workspace sidebar filter is active on this screen (`all` or `progress`). */
export const SIDEBAR_FILTER_KEY = "stoa.sidebar.filter";
/** Whether this screen keeps the rail hidden, opening it over the work area on demand. */
export const SIDEBAR_COLLAPSED_KEY = "stoa.sidebar.collapsed";
/** Names this browser in mutation receipts. */
export const CLIENT_ID_KEY = "stoa.clientId";
/** Names this Android installation; logout revokes its Push registration on the Server. */
export const INSTALLATION_ID_KEY = "stoa.nativeInstallationId";
/** The last applied app theme, read by `public/theme-boot.js` before the first paint. */
export const THEME_KEY = "stoa.theme";
/** This device's own app and Terminal appearance. */
export const DEVICE_SETTINGS_KEY = "stoa.deviceSettings";

export type StoredTheme = "system" | "light" | "dark";

/** The theme remembered from the last session, or `null` before any was applied here. */
export function storedTheme(): StoredTheme | null {
  try {
    const value = localStorage.getItem(THEME_KEY);
    return value === "system" || value === "light" || value === "dark" ? value : null;
  } catch {
    return null;
  }
}

export function rememberTheme(theme: StoredTheme) {
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // Storage can be unavailable in hardened or embedded browsing contexts.
  }
}

/** Keys that describe the device, not the person's work, and so survive logout. */
const DEVICE_KEYS: ReadonlySet<string> = new Set([
  SIDEBAR_WIDTH_KEY,
  SIDEBAR_FILTER_KEY,
  SIDEBAR_COLLAPSED_KEY,
  CONVERSATION_WIDTH_KEY,
  CLIENT_ID_KEY,
  INSTALLATION_ID_KEY,
  DEVICE_SETTINGS_KEY,
  LOGOUT_KEY_CLEANUP,
  DRAFT_OWNER,
]);
/** Databases the UI opens, for browsers that cannot list databases. */
const KNOWN_DATABASES = [draftStoreName("stoa-attachment-bytes"), "stoa-project-icon-cache"];

/**
 * Removes what the registered person left in this browser: the mutation outbox, window navigation,
 * notification cursors, the Host drafts and settings in `localStorage`, all of
 * `sessionStorage`, and the non-key IndexedDB databases. Device key storage is cleared
 * separately under its enrollment lock. A database another connection holds open is deleted once that connection closes, at the
 * latest when the page unloads, so this waits for it at most `timeoutMs`.
 */
export async function clearUserStorage(timeoutMs = 2_000) {
  try {
    const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index));
    for (const key of keys) if (key !== null && !DEVICE_KEYS.has(key)) localStorage.removeItem(key);
  } catch {
    // Storage can be unavailable in hardened or embedded browsing contexts.
  }
  try {
    sessionStorage.clear();
  } catch {
    // As above.
  }
  if (typeof indexedDB === "undefined") return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    deleteDatabases(indexedDB),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    }),
  ]);
  clearTimeout(timer);
}

async function deleteDatabases(factory: IDBFactory) {
  const listed = await factory.databases?.().catch(() => []);
  const names = new Set([...KNOWN_DATABASES, ...(listed ?? []).flatMap((db) => db.name ?? [])]);
  await Promise.all(
    [...names]
      .filter((name) => name !== DEVICE_KEY_DATABASE)
      .map(
        (name) =>
          new Promise<void>((resolve) => {
            try {
              const request = factory.deleteDatabase(name);
              request.onsuccess = () => resolve();
              request.onerror = () => resolve();
              // Proceeds by itself when the open connection closes.
              request.onblocked = () => resolve();
            } catch {
              resolve();
            }
          }),
      ),
  );
}

/** Starts the page again, so no in-memory copy of cleared state survives or is saved back. */
export function reloadPage() {
  window.location.reload();
}
