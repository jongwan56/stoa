import { errorFingerprint, recordTelemetry } from "./telemetry";

interface SequentialReaderOptions<T> {
  /** Names the value in a failed read's `client.error`. */
  name: string;
  load: (signal: AbortSignal) => Promise<T>;
  onValue: (value: T) => void;
  /** After a read that failed, before the next request reads again. */
  onFailure?: () => void;
  equals?: (previous: T, next: T) => boolean;
  enabled: () => boolean;
}

/**
 * Reads a value when asked, one read at a time. A request made during a read reads once more after
 * it, since that read may have started before the change it was asked for. Nothing reads on a clock:
 * a failed read waits for the next request, which the caller's events make.
 */
export class SequentialReader<T> {
  private controller: AbortController | undefined;
  private inFlight = false;
  private refreshRequested = false;
  private stopped = false;
  private hasValue = false;
  private lastValue: T | undefined;

  constructor(private readonly options: SequentialReaderOptions<T>) {}

  refresh() {
    if (this.stopped) return;
    if (!this.options.enabled()) {
      this.pause();
      return;
    }
    if (this.inFlight) {
      this.refreshRequested = true;
      return;
    }
    void this.run();
  }

  pause() {
    this.refreshRequested = false;
    this.controller?.abort();
  }

  stop() {
    this.stopped = true;
    this.pause();
  }

  private async run() {
    this.inFlight = true;
    this.controller = new AbortController();
    try {
      const value = await this.options.load(this.controller.signal);
      const unchanged = this.hasValue && this.options.equals?.(this.lastValue as T, value) === true;
      this.lastValue = value;
      this.hasValue = true;
      if (!this.stopped && !unchanged) this.options.onValue(value);
    } catch (error) {
      if (!isAbort(error)) {
        recordTelemetry("client.error", {
          tags: { type: "read", scope: this.options.name, ...errorFingerprint(error) },
        });
        if (!this.stopped) {
          this.hasValue = false;
          this.options.onFailure?.();
        }
      }
    } finally {
      this.inFlight = false;
      this.controller = undefined;
      if (this.stopped || !this.options.enabled()) {
        this.refreshRequested = false;
      } else if (this.refreshRequested) {
        this.refreshRequested = false;
        void this.run();
      }
    }
  }
}

function isAbort(error: unknown) {
  return error instanceof DOMException && error.name === "AbortError";
}
