import { COARSE_POINTER_QUERY } from "./touch-input";

const EDITABLE =
  'textarea, [contenteditable=""], [contenteditable="true"], input:not([type="button"], [type="checkbox"], [type="color"], [type="file"], [type="radio"], [type="range"], [type="reset"], [type="submit"])';
/** A visual viewport this much shorter than its tallest height is treated as a keyboard. */
const KEYBOARD_MIN_HEIGHT = 120;

/**
 * Marks `html[data-keyboard="open"]` while an on-screen keyboard likely covers part of the
 * viewport: on a touch device, an editable element took focus and the visual viewport has shrunk
 * from its tallest height on the current screen and orientation. The chrome above the Pane folds
 * away and the Agent composer condenses meanwhile, giving the Pane the rows the keyboard takes.
 */
export function installVirtualKeyboardState(
  root: HTMLElement = document.documentElement,
  target: Window = window,
) {
  const viewport = target.visualViewport;
  if (!viewport || !target.matchMedia(COARSE_POINTER_QUERY).matches) return () => {};
  let screenSize = "";
  let tallest = 0;
  let scheduled = false;
  let frame = 0;
  const update = () => {
    scheduled = false;
    // Screen dimensions, unlike the viewport, do not change when a keyboard resizes the page. They
    // change with the orientation and when a foldable moves to its other screen.
    const next = `${target.screen.width}x${target.screen.height}`;
    if (next !== screenSize) {
      screenSize = next;
      tallest = 0;
    }
    tallest = Math.max(tallest, viewport.height);
    const focused = target.document.activeElement;
    const editing = focused instanceof HTMLElement && focused.matches(EDITABLE);
    // A keyboard stays until the viewport grows back: after its field loses focus it is still on
    // screen while it closes, and the control just tapped must not move under the finger.
    const open =
      viewport.height < tallest - KEYBOARD_MIN_HEIGHT &&
      (editing || root.dataset.keyboard === "open");
    if (open) root.dataset.keyboard = "open";
    else delete root.dataset.keyboard;
  };
  // Focus moves before the next element is active; measure once the change has settled.
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    frame = target.requestAnimationFrame(update);
  };
  update();
  viewport.addEventListener("resize", schedule);
  target.document.addEventListener("focusin", schedule);
  target.document.addEventListener("focusout", schedule);
  return () => {
    if (scheduled) target.cancelAnimationFrame(frame);
    viewport.removeEventListener("resize", schedule);
    target.document.removeEventListener("focusin", schedule);
    target.document.removeEventListener("focusout", schedule);
    delete root.dataset.keyboard;
  };
}
