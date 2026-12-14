/** Reading keys as the Pane's fields and shortcuts need them. */

/**
 * Whether `event` is the find shortcut: F with the platform's command key alone (⌘ on a Mac, Ctrl
 * elsewhere), without Shift or Alt.
 */
export function isFindKey(
  event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">,
  mac: boolean,
): boolean {
  if (event.key.toLowerCase() !== "f" || event.shiftKey || event.altKey) return false;
  const command = mac ? event.metaKey : event.ctrlKey;
  const other = mac ? event.ctrlKey : event.metaKey;
  return command && !other;
}

/**
 * Whether `event` is the save shortcut: S with the platform's command key alone (⌘ on a Mac, Ctrl
 * elsewhere), without Shift or Alt. Matches by physical `KeyS` when available so non-Latin layouts
 * (such as Korean) still save.
 */
export function isSaveKey(
  event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">,
  mac: boolean,
): boolean {
  const keyMatches = event.code ? event.code === "KeyS" : event.key.toLowerCase() === "s";
  if (!keyMatches || event.shiftKey || event.altKey) return false;
  const command = mac ? event.metaKey : event.ctrlKey;
  const other = mac ? event.ctrlKey : event.metaKey;
  return command && !other;
}

/**
 * Whether a key belongs to an input method's composition (a Korean syllable being formed, a
 * Japanese conversion): such a key is the input method's, Enter included. Safari reports the key
 * that ends a composition with `isComposing` false but key code 229.
 */
export function isComposingKey(
  event: Pick<Partial<KeyboardEvent>, "isComposing" | "keyCode">,
): boolean {
  return event.isComposing === true || event.keyCode === 229;
}
