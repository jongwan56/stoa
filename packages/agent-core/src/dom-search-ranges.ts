const blockNames = ["p", "pre", "li", "td", "th", "h1", "h2", "h3", "h4", "h5", "h6"];
const textBlock = blockNames
  .flatMap((name) => [name, `[data-stoa-markdown-tag="${name}"]`])
  .join(",");
const decoration =
  'button, [role="button"], svg, script, style, [aria-hidden="true"], [data-stoa-markdown-ignore="true"]';

type TextSpan = { node: Text; end: number };
type Passage = { value: string; spans: TextSpan[] };

function* passages(root: HTMLElement): Generator<Passage> {
  const descendants = root.ownerDocument.createTreeWalker(
    root,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
  );
  let owner: Element | undefined;
  let passage: Passage = { value: "", spans: [] };

  for (let node = descendants.nextNode(); node; node = descendants.nextNode()) {
    if (node instanceof Element && node.matches(textBlock)) {
      if (passage.spans.length) yield passage;
      passage = { value: "", spans: [] };
      owner = node;
    }
    if (!(node instanceof Text) || !node.length) continue;
    const parent = node.parentElement;
    if (!parent || parent.closest(decoration)) continue;
    const belongTo = parent.closest(textBlock) ?? root;
    if (owner !== belongTo) {
      if (passage.spans.length) yield passage;
      passage = { value: "", spans: [] };
      owner = belongTo;
    }
    passage.value += node.data;
    passage.spans.push({ node, end: passage.value.length });
  }
  if (passage.spans.length) yield passage;
}

function* matchPassage({ value, spans }: Passage, query: RegExp): Generator<Range> {
  let first = 0;
  let last = 0;
  for (const match of value.matchAll(query)) {
    const from = match.index;
    const to = from + match[0].length;
    while ((spans[first]?.end ?? Infinity) <= from) first++;
    if (last < first) last = first;
    while ((spans[last]?.end ?? Infinity) < to) last++;
    const start = spans[first];
    const end = spans[last];
    if (!start || !end) continue;
    const range = start.node.ownerDocument.createRange();
    range.setStart(start.node, from - start.end + start.node.length);
    range.setEnd(end.node, to - end.end + end.node.length);
    yield range;
  }
}

export function findMessageRows(root: HTMLElement | null, id: string): HTMLElement[] {
  if (!root) return [];
  const css = (globalThis as { CSS?: { escape?: (value: string) => string } }).CSS;
  if (css?.escape)
    return [...root.querySelectorAll<HTMLElement>(`[data-message-id="${css.escape(id)}"]`)];
  return [...root.querySelectorAll<HTMLElement>("[data-message-id]")].filter(
    (element) => element.dataset.messageId === id,
  );
}

export function findMessageMatches(root: HTMLElement | null, id: string, query: string) {
  const matches: Range[] = [];
  for (const row of findMessageRows(root, id)) matches.push(...findRenderedMatches(row, query));
  return matches;
}

export function findRenderedMatches(row: HTMLElement, query: string): Range[] {
  const text = query.trim();
  if (!text) return [];
  const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  const pattern = new RegExp(escaped, "giu");
  const contents = row.querySelectorAll<HTMLElement>('[data-message-text="true"]');
  const result: Range[] = [];
  for (const scope of contents) {
    for (const passage of passages(scope)) result.push(...matchPassage(passage, pattern));
  }
  return result;
}
