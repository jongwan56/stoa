import { type Signal, signal } from "@stoa/view/reactive";

// Stoa marks an open on-screen keyboard on the document root (`virtual-keyboard.ts` in the Web
// app); the inline Composer folds its toolbar under the field meanwhile.

function marked(): boolean {
  return document.documentElement.dataset.keyboard === "open";
}

function watch(changed: () => void): () => void {
  const observer = new MutationObserver(changed);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-keyboard"],
  });
  return () => observer.disconnect();
}

let followed: Signal<boolean> | undefined;

/** Whether an on-screen keyboard is open, followed reactively for as long as the page lives. */
export function onScreenKeyboardOpen(): boolean {
  if (typeof document === "undefined") return false;
  if (!followed) {
    const open = signal(marked());
    watch(() => open.set(marked()));
    followed = open;
  }
  return followed();
}
