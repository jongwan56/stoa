/**
 * Marks a scrolling list with `data-scroll-start` while rows are hidden above its top edge and
 * `data-scroll-end` while rows are hidden below its bottom edge, so `.scroll-edges` (styles.css)
 * fades the rows out at that edge instead of cutting them off against the rows fixed around the
 * list. Call the returned cleanup when the list goes away.
 */
export function trackScrollEdges(element: HTMLElement | null) {
  if (!element) return;
  const update = () => {
    element.toggleAttribute("data-scroll-start", element.scrollTop > 0);
    element.toggleAttribute(
      "data-scroll-end",
      element.scrollTop + element.clientHeight < element.scrollHeight - 1,
    );
  };
  // The list's own height and its rows' height both move the edges: a resized window, a closed
  // Tab, a Workspace added or filtered out.
  const resize = typeof ResizeObserver === "function" ? new ResizeObserver(update) : null;
  const observeRows = () => {
    if (!resize) return;
    resize.disconnect();
    resize.observe(element);
    for (const row of element.children) resize.observe(row);
  };
  const rows =
    typeof MutationObserver === "function"
      ? new MutationObserver(() => {
          observeRows();
          update();
        })
      : null;
  element.addEventListener("scroll", update, { passive: true });
  rows?.observe(element, { childList: true });
  observeRows();
  update();
  return () => {
    element.removeEventListener("scroll", update);
    resize?.disconnect();
    rows?.disconnect();
  };
}
