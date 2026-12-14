/**
 * What every menu, list and sheet of the Agent Pane does while it is open: it sits in the Pane's
 * overlay registry above whatever the Pane already had open, so the Pane's shortcuts, find and
 * Composer leave keys and focus to it, and it takes the cursor out of a text field as it opens, so
 * an on-screen keyboard goes away. The Stoa primitive under it handles its own keys and focus.
 */
import { openPaneOverlay, topOverlayLayer } from "@stoa/agent-core/overlays";
import { type Accessor, effect, onCleanup } from "@stoa/view";

/** How far above the topmost open overlay a floating layer registers, as the Host's did. */
const FLOATING_LAYER_STEP = 10;

/** Registers the overlay with the Pane while `open()`; it takes no keys of its own. */
export function paneOverlay(open: Accessor<boolean>): void {
  effect(() => {
    if (!open()) return;
    onCleanup(openPaneOverlay({ layer: topOverlayLayer() + FLOATING_LAYER_STEP }));
  });
}

const textEntry = 'input, textarea, [contenteditable]:not([contenteditable="false"])';

function releaseTextField(): void {
  const active = document.activeElement;
  if (active instanceof HTMLElement && active.matches(textEntry)) active.blur();
}

/**
 * Takes the cursor out of a text field each time `open()` turns true, and again a frame and 150ms
 * later, since a field that just lost a press may take the cursor back.
 */
export function dismissKeyboardOnOpen(open: Accessor<boolean>): void {
  effect(() => {
    if (!open()) return;
    releaseTextField();
    const frame = requestAnimationFrame(releaseTextField);
    const timer = setTimeout(releaseTextField, 150);
    onCleanup(() => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    });
  });
}
