// Keep this aligned with the system-overlay no-drag controls in styles.css.
const INTERACTIVE_WINDOW_REGION_SELECTOR = [
  "a",
  "button",
  "input",
  "select",
  "textarea",
  "label",
  "summary",
  '[contenteditable]:not([contenteditable="false"])',
  '[role="button"]',
  '[role="link"]',
  '[role="menuitem"]',
  '[role="tab"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="option"]',
].join(",");

/** Input types whose contents are text, where the system text menu (cut, copy, paste) belongs. */
const TEXT_INPUT_TYPES = new Set(["text", "search", "email", "url", "tel", "password", "number"]);

/**
 * Text fields and selected text keep the system's own text menu, as in native apps: cut, copy,
 * paste, spelling and look up. Terminals draw their own app menu instead.
 */
function usesSystemTextMenu(target: EventTarget | null, documentRoot: Document) {
  const element = targetElement(target);
  if (!element || element.closest(".xterm")) return false;
  const field = element.closest<HTMLElement>(
    'input, textarea, [contenteditable]:not([contenteditable="false"])',
  );
  if (field) return !(field instanceof HTMLInputElement) || TEXT_INPUT_TYPES.has(field.type);
  const selection = documentRoot.getSelection();
  if (!selection || selection.isCollapsed) return false;
  for (let index = 0; index < selection.rangeCount; index += 1)
    if (selection.getRangeAt(index).intersectsNode(element)) return true;
  return false;
}

export function installDesktopInteractionPolicy(documentRoot: Document = document) {
  const preventNativeDrag = (event: Event) => {
    if (documentRoot.documentElement.dataset.client === "desktop") event.preventDefault();
  };
  const preventSecondaryPointer = (event: Event) => {
    if (
      documentRoot.documentElement.dataset.client === "desktop" &&
      event instanceof MouseEvent &&
      event.button === 2 &&
      !usesWindowsSystemMenu(event.target, documentRoot.documentElement) &&
      !targetElement(event.target)?.closest("[data-app-context-menu]") &&
      !targetElement(event.target)?.closest("[data-agent-root]") &&
      !usesSystemTextMenu(event.target, documentRoot)
    ) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  const preventBrowserContextMenu = (event: Event) => {
    if (
      documentRoot.documentElement.dataset.client === "desktop" &&
      !usesWindowsSystemMenu(event.target, documentRoot.documentElement) &&
      !targetElement(event.target)?.closest("[data-app-context-menu]") &&
      !usesSystemTextMenu(event.target, documentRoot)
    ) {
      event.preventDefault();
      // The panel opens its own menus from this event; only the WebView menu is
      // withheld there.
      if (!targetElement(event.target)?.closest("[data-agent-root]")) event.stopPropagation();
    }
  };

  documentRoot.addEventListener("dragstart", preventNativeDrag, true);
  documentRoot.addEventListener("pointerdown", preventSecondaryPointer, true);
  documentRoot.addEventListener("contextmenu", preventBrowserContextMenu, true);
  return () => {
    documentRoot.removeEventListener("dragstart", preventNativeDrag, true);
    documentRoot.removeEventListener("pointerdown", preventSecondaryPointer, true);
    documentRoot.removeEventListener("contextmenu", preventBrowserContextMenu, true);
  };
}

function usesWindowsSystemMenu(target: EventTarget | null, root: HTMLElement) {
  if (
    root.dataset.nativePlatform !== "windows" ||
    root.dataset.nativeWindowChrome !== "systemOverlay"
  )
    return false;
  const element = targetElement(target);
  const dragRegion = element?.closest<HTMLElement>("[data-tauri-drag-region]");
  if (!element || !dragRegion) return false;
  const interactive = element.closest<HTMLElement>(INTERACTIVE_WINDOW_REGION_SELECTOR);
  return !interactive || !dragRegion.contains(interactive);
}

function targetElement(target: EventTarget | null) {
  if (target instanceof Element) return target;
  return target instanceof Node ? target.parentElement : null;
}
