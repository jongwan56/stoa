import { type Accessor, effect, onCleanup, signal, untrack } from "@stoa/view";
import { reloadRequired } from "./protocol-guard";

/** How long the page must have been out of sight before it may reload itself. */
export const HIDDEN_BEFORE_RELOAD_MS = 30_000;
/** How long after the page returns a new Web found only then may still be applied. */
export const RETURN_WINDOW_MS = 5_000;

const codeMissing = signal(false);

/**
 * Notes when a part of this page's Web fails to load, as when a newer Web has replaced it on the
 * Server. The browser keeps a failed module failed, so only a reload brings that part back; the
 * page itself keeps working and its connections stay open.
 */
export function watchMissingCode() {
  window.addEventListener("vite:preloadError", () => codeMissing.set(true));
}

/** Whether the update action offers a Reload: the Server speaks another protocol, or a part of
 * this Web could not be loaded. Only the first also lets the page reload by itself. */
export const reloadNeeded: Accessor<boolean> = () => reloadRequired() || codeMissing();

/**
 * Whether the page holds nothing a reload would lose: no open dialog, and no text field with text
 * in it. The Terminal's own hidden field does not count; what is typed there is already sent.
 */
export function nothingUnsent(root: Document = document): boolean {
  if (root.querySelector('[role="dialog"], [role="alertdialog"]')) return false;
  const fields = root.querySelectorAll<HTMLElement>(
    'textarea, input, [contenteditable="true"], [contenteditable="plaintext-only"]',
  );
  for (const field of fields) {
    if (field.classList.contains("xterm-helper-textarea")) continue;
    if (field instanceof HTMLInputElement) {
      if (["text", "search", "url", "email", "password", "tel", "number"].includes(field.type)) {
        if (field.value) return false;
      }
    } else if (field instanceof HTMLTextAreaElement) {
      if (field.value) return false;
    } else if (field.textContent?.trim()) return false;
  }
  return true;
}

/**
 * Applies a new Web without asking when nobody is looking at the page and it holds nothing to
 * lose: after the page has been hidden for a while, or right as it returns from having been
 * hidden that long, before it is touched. Otherwise the footer's update action stays for the person.
 * Watches the page for the current scope.
 */
export function webAutoUpdate(
  changed: Accessor<boolean>,
  reload: () => void = () => window.location.reload(),
) {
  let hiddenAt: number | null = document.visibilityState === "hidden" ? Date.now() : null;
  let away = 0;
  let returnedAt = 0;
  let timer: number | undefined;
  let touched = false;
  const decide = () => {
    window.clearTimeout(timer);
    if (!untrack(changed)) return;
    if (hiddenAt !== null) {
      const wait = HIDDEN_BEFORE_RELOAD_MS - (Date.now() - hiddenAt);
      if (wait > 0) timer = window.setTimeout(decide, wait);
      else if (nothingUnsent()) reload();
      return;
    }
    if (
      !touched &&
      away >= HIDDEN_BEFORE_RELOAD_MS &&
      Date.now() - returnedAt <= RETURN_WINDOW_MS &&
      nothingUnsent()
    )
      reload();
  };
  const onVisibility = () => {
    if (document.visibilityState === "hidden") {
      hiddenAt = Date.now();
    } else {
      away = hiddenAt === null ? 0 : Date.now() - hiddenAt;
      hiddenAt = null;
      returnedAt = Date.now();
      touched = false;
    }
    decide();
  };
  const onTouch = () => {
    touched = true;
  };
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pointerdown", onTouch, true);
  window.addEventListener("keydown", onTouch, true);
  onCleanup(() => {
    window.clearTimeout(timer);
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pointerdown", onTouch, true);
    window.removeEventListener("keydown", onTouch, true);
  });
  effect(() => {
    if (changed()) untrack(decide);
  });
}
