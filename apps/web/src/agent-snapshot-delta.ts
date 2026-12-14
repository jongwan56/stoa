/** The last fully assembled Host state. Live events update the conversation model separately. */
export type SnapshotBase = { id: string; state: unknown };

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function restoreSnapshot(state: unknown, base: SnapshotBase | undefined): unknown {
  if (!object(state) || !Object.hasOwn(state, "stoaSnapshotDelta")) return state;
  const delta = state.stoaSnapshotDelta;
  if (!object(delta) || !base || delta.base !== base.id || !object(base.state))
    throw new Error("Unknown Agent snapshot base");
  const prior = base.state;
  const next = delta.state;
  if (
    !object(next) ||
    !object(next.timeline) ||
    !object(prior.timeline) ||
    typeof next.timeline.epoch !== "string" ||
    next.timeline.epoch !== prior.timeline.epoch ||
    !Array.isArray(prior.timeline.rows) ||
    !Array.isArray(next.timeline.rows) ||
    !Array.isArray(delta.reuse)
  )
    throw new Error("Invalid Agent snapshot delta");
  const fields = delta.reuse.map((key: unknown) => {
    if (typeof key !== "string" || !Object.hasOwn(prior, key) || Object.hasOwn(next, key))
      throw new Error("Invalid reused Agent snapshot field");
    return [key, prior[key]];
  });
  const oldRows = prior.timeline.rows;
  const rows = next.timeline.rows.map((row: unknown) => {
    if (object(row)) return row;
    if (typeof row !== "number" || !Number.isSafeInteger(row) || row < 0 || row >= oldRows.length)
      throw new Error("Invalid reused Agent snapshot row");
    return oldRows[row];
  });
  return { ...Object.fromEntries(fields), ...next, timeline: { ...next.timeline, rows } };
}
