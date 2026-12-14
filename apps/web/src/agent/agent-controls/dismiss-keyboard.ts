/**
 * Takes the cursor out of the text field that holds it, so an on-screen keyboard goes away, as
 * React Native's `Keyboard.dismiss()` blurs the focused text input.
 */
export function dismissKeyboard(): void {
  const active = document.activeElement;
  if (
    active instanceof HTMLElement &&
    active.matches('input, textarea, [contenteditable]:not([contenteditable="false"])')
  )
    active.blur();
}
