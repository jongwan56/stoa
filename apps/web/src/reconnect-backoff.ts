/**
 * How long the retries keep their first interval. A Server or Daemon being replaced is back
 * within seconds, and doubling from the first failure stretched a 4-second outage to 7.
 */
export const RECONNECT_STEADY_MS = 10_000;

export class ReconnectBackoff {
  private delay: number;
  private waited = 0;

  constructor(
    private readonly initialMs: number,
    private readonly maximumMs: number,
    private readonly steadyMs = RECONNECT_STEADY_MS,
  ) {
    this.delay = initialMs;
  }

  next() {
    const current = this.delay;
    this.waited += current;
    if (this.waited >= this.steadyMs) this.delay = Math.min(this.delay * 2, this.maximumMs);
    return current;
  }

  reset() {
    this.delay = this.initialMs;
    this.waited = 0;
  }
}
