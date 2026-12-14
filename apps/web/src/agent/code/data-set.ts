/**
 * A `dataSet` the Agent UI declares (React Native's form of data attributes) as the DOM
 * `data-*` attributes it stands for, so markers the Pane's logic reads (the code surface's `data-pmono`, the selection copy's Markdown tags) stay
 * where that logic looks for them.
 */
export function dataAttributes(dataSet: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(dataSet).map(([key, value]) => [
      `data-${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`,
      value,
    ]),
  );
}
