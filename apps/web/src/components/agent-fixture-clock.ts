declare global {
  var stoaFixtureStartedAt: number | undefined;
}

const startedAt = globalThis.stoaFixtureStartedAt ?? Date.now();

/** A seeded event's time, in seconds relative to when the fixture clock started. */
export function fixtureTimestamp(offsetSeconds: number): string {
  return new Date(startedAt + offsetSeconds * 1000).toISOString();
}
