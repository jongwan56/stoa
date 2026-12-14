import { isComposingKey } from "@stoa/agent-core/input-keyboard";
import { coarsePointer, usingHardwareKeyboard } from "@/touch-input";
import type { OpenMethod } from "@/ui/layer";

/** A touch press leaves the keyboard down. A physical key can open straight into search. */
export function focusSearchOnOpen(method: OpenMethod): boolean {
  return !coarsePointer() || (method === "keyboard" && usingHardwareKeyboard());
}

/** Let a physical keyboard start a search even after a touch opened the picker. */
export function typeIntoPickerSearch(event: KeyboardEvent, field?: HTMLInputElement | null) {
  if (
    !field?.isConnected ||
    event.defaultPrevented ||
    isComposingKey(event) ||
    !event.code ||
    event.key.length !== 1 ||
    event.key === " " ||
    event.metaKey ||
    ((event.ctrlKey || event.altKey) && !event.getModifierState("AltGraph")) ||
    (event.target instanceof HTMLElement &&
      (event.target.isContentEditable || event.target.matches("input, textarea, select")))
  )
    return;

  event.preventDefault();
  field.focus({ preventScroll: true });
  const start = field.selectionStart ?? field.value.length;
  const end = field.selectionEnd ?? start;
  field.setRangeText(event.key, start, end, "end");
  field.dispatchEvent(
    new InputEvent("input", { bubbles: true, data: event.key, inputType: "insertText" }),
  );
}
