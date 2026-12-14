/** Reveal the keyboard-focused control and its shadow when native Tab leaves it at a scroll edge. */
export function revealHorizontalFocus(event: FocusEvent) {
  const { currentTarget: scroller, target: control } = event;
  if (
    !(scroller instanceof HTMLElement) ||
    !(control instanceof HTMLElement) ||
    !control.matches(":focus-visible")
  )
    return;

  const viewport = scroller.getBoundingClientRect();
  const innerLeft = viewport.left + scroller.clientLeft;
  const { scrollPaddingLeft, scrollPaddingRight } = getComputedStyle(scroller);
  const left = innerLeft + Number.parseFloat(scrollPaddingLeft);
  const right = innerLeft + scroller.clientWidth - Number.parseFloat(scrollPaddingRight);
  const box = control.getBoundingClientRect();
  // A scroll offset may be rounded to an integer even when the controls have fractional widths.
  if (box.left < left) scroller.scrollLeft += Math.floor(box.left - left);
  else if (box.right > right) scroller.scrollLeft += Math.ceil(box.right - right);
}
