/**
 * What the Agent Pane has open over itself: a menu, a list, a sheet, the fullscreen editor, a hover
 * card. Each registers here while it is open, at a layer. While anything is open the Pane's
 * shortcuts, its find and the Composer leave keys and focus alone, and the overlay on top is
 * offered each key first: a key it takes goes no further.
 */

export interface PaneOverlay {
  /** Higher layers sit above lower ones; of equal layers the one opened last is on top. */
  layer: number;
  /** Offered each key while the overlay is on top; true when it took the key. */
  takeKey?(event: KeyboardEvent): boolean;
}

/** The open overlays, in the order they opened. */
const opened: PaneOverlay[] = [];

function onTop(): PaneOverlay | undefined {
  return opened.reduce<PaneOverlay | undefined>(
    (top, overlay) => (top && top.layer > overlay.layer ? top : overlay),
    undefined,
  );
}

/** Whether the Pane has any overlay open. */
export function overlayOpen(): boolean {
  return opened.length > 0;
}

/** The layer of the overlay on top, 0 when none is open. */
export function topOverlayLayer(): number {
  return onTop()?.layer ?? 0;
}

function offer(event: KeyboardEvent): void {
  // A key that finishes an input method's composition belongs to the field composing it.
  if (event.isComposing || event.key === "Process") return;
  if (onTop()?.takeKey?.(event) !== true) return;
  event.stopPropagation();
  event.stopImmediatePropagation();
}

/**
 * Registers `overlay` as open until the returned function is called. The overlay is read when a key
 * arrives, so its owner may change its layer or handler in place.
 */
export function openPaneOverlay(overlay: PaneOverlay): () => void {
  if (opened.length === 0) window.addEventListener("keydown", offer, true);
  opened.push(overlay);
  return () => {
    const at = opened.indexOf(overlay);
    if (at === -1) return;
    opened.splice(at, 1);
    if (opened.length === 0) window.removeEventListener("keydown", offer, true);
  };
}
