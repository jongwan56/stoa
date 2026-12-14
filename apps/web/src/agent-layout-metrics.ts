/** Page-lifetime totals for the two synchronous width reads in the Agent UI. */
const totals = {
  historyColumn: { count: 0, durationMs: 0 },
  composerToolbar: { count: 0, durationMs: 0 },
};

export function measureAgentWidth(element: HTMLElement, kind: keyof typeof totals): number {
  const start = performance.now();
  const width = element.getBoundingClientRect().width;
  const elapsed = performance.now() - start;
  totals[kind].count++;
  totals[kind].durationMs += elapsed;
  return width;
}

/** Read only when the metrics SDK collects, including work done before the SDK loaded. */
export function agentWidthMeasurements() {
  return Object.entries(totals);
}
