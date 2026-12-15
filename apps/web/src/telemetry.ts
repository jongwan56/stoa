/**
 * Content-free client telemetry. Events are OpenTelemetry log records and browser health is
 * OpenTelemetry metrics, exported through the Server's `/api/otlp` relay.
 *
 * This module stays small and synchronous: call sites record events here at any time, and the
 * OpenTelemetry SDK (`telemetry-sdk.ts`) loads lazily after the first paint. Events recorded
 * before it loads wait in a bounded buffer.
 */

export interface TelemetryFields {
  durationMs?: number;
  values?: Record<string, number>;
  tags?: Record<string, string | number | boolean>;
}

export type TelemetryPlatform = "web" | "macos" | "windows" | "android";

/** One recorded event, normalized and screened, as the SDK turns it into a log record. */
export interface TelemetryRecord {
  name: string;
  timestampMs: number;
  durationMs?: number;
  values?: Record<string, number>;
  tags?: Record<string, string>;
  /** `wifi` or the browser's effective connection class when the event was recorded. */
  connection?: string;
}

export type TelemetrySink = (record: TelemetryRecord) => void;

const MAX_PENDING = 256;
/** How long the SDK waits for a native shell to report its platform, which its resource names. */
const PLATFORM_WAIT_MS = 5_000;
const pending: TelemetryRecord[] = [];
let sink: TelemetrySink | null = null;
let flushSink: (() => Promise<void>) | null = null;
let installed = false;
let observedProjectionSequence = 0;
const pendingProjectionSequences = new Map<number, { started: number; kind: string }>();
let resolvePlatform: (platform: TelemetryPlatform) => void = () => {};
const platformKnown = new Promise<TelemetryPlatform>((resolve) => {
  resolvePlatform = resolve;
});

/** Reports the shell the page runs in once it is known; the plain Web build reports `web`. */
export function setTelemetryPlatform(platform: TelemetryPlatform) {
  resolvePlatform(platform);
}

/** `wifi`, otherwise the browser's effective connection class, when the browser reports it. */
export function networkClass() {
  const connection = (
    navigator as Navigator & { connection?: { effectiveType?: string; type?: string } }
  ).connection;
  const network = connection?.type === "wifi" ? "wifi" : connection?.effectiveType;
  return network?.slice(0, 64);
}

/** Routes recorded events to `next`, first those recorded before it. The SDK loader connects
 * its logger here; tests connect a collector. `null` buffers again. */
export function setTelemetrySink(next: TelemetrySink | null, flush?: () => Promise<void>) {
  sink = next;
  flushSink = next ? (flush ?? null) : null;
  if (next) for (const record of pending.splice(0)) next(record);
}

/** Records how the first same-origin API response of a page start or an Android resume reached
 * the Server: its HTTP protocol, whether it needed a new connection, and when it started on the
 * page's monotonic clock. WebSocket handshakes have no timing entries, so this is the comparison
 * point for `client.transport_open` at the same moment. */
export function recordConnectNetwork(kind: "start" | "resume") {
  if (!("PerformanceObserver" in window)) return;
  const prefix = `${window.location.origin}/api/`;
  let observer: PerformanceObserver | null = null;
  const stop = () => {
    window.clearTimeout(timer);
    observer?.disconnect();
  };
  const timer = window.setTimeout(stop, 15_000);
  try {
    observer = new PerformanceObserver((list) => {
      const entry = list
        .getEntries()
        .find((value): value is PerformanceResourceTiming => value.name.startsWith(prefix));
      if (!entry) return;
      stop();
      recordTelemetry("client.connect_network", {
        durationMs: entry.duration,
        tags: {
          kind,
          protocol: entry.nextHopProtocol || "unknown",
          reused: entry.connectEnd === entry.connectStart,
        },
        values: {
          atMs: entry.startTime,
          dnsMs: entry.domainLookupEnd - entry.domainLookupStart,
          connectMs: entry.connectEnd - entry.connectStart,
          tlsMs:
            entry.secureConnectionStart > 0 ? entry.connectEnd - entry.secureConnectionStart : 0,
          waitMs: entry.responseStart - entry.requestStart,
        },
      });
    });
    // A page start's first request precedes this observer; a resume's comes after it.
    observer.observe({ type: "resource", buffered: kind === "start" });
  } catch {
    // Resource timing observation is optional in embedded WebViews.
    stop();
  }
}

export type TransportType = "control" | "agents" | "terminals";
export type TransportOpenResult = "open" | "error" | "timeout" | "abandoned";

/** Times one physical WebSocket from creation until it opens or is given up, recorded once as
 * `client.transport_open`. `atMs` places the attempt on the page's monotonic clock, so attempts
 * on different sockets and the API request of `client.connect_network` line up exactly. */
export function startTransportOpen(type: TransportType, route: string) {
  const startedAt = performance.now();
  let ended = false;
  return (result: TransportOpenResult) => {
    if (ended) return;
    ended = true;
    recordTelemetry("client.transport_open", {
      durationMs: performance.now() - startedAt,
      values: { atMs: startedAt },
      tags: { type, route, result },
    });
  };
}

/**
 * Stable, content-free identity for a client error: the error class, the top stack frame's
 * bundle file and position, and a short hash of both. Messages are never included because they
 * can carry prompts, paths or Agent output.
 */
export function errorFingerprint(
  reason: unknown,
  location?: { filename?: string; lineno?: number; colno?: number; message?: string },
): { kind: string; source: string; code: string } {
  const kind =
    reason instanceof Error
      ? reason.name || "Error"
      : reason === null || reason === undefined
        ? browserErrorKind(location?.message)
        : `NonError:${typeof reason}`;
  let source = "";
  if (location?.filename) {
    source = `${basename(location.filename)}:${location.lineno ?? 0}:${location.colno ?? 0}`;
  } else if (reason instanceof Error && typeof reason.stack === "string") {
    const frame = reason.stack
      .split("\n")
      .map((line) => line.trim())
      .find((line) => /:\d+:\d+\)?$/.test(line));
    const match = frame?.match(/([^/\\()\s]+):(\d+):(\d+)\)?$/);
    if (match) source = `${basename(match[1] ?? "")}:${match[2]}:${match[3]}`;
  }
  const safeKind = kind.replace(/[^A-Za-z0-9_:.-]/g, "").slice(0, 64) || "Error";
  const safeSource = source.replace(/[^A-Za-z0-9_:.-]/g, "").slice(0, 64);
  return { kind: safeKind, source: safeSource, code: fnv1a(`${safeKind}|${safeSource}`) };
}

/** Some browsers report a ResizeObserver delivery limit with no Error object or stack. */
function browserErrorKind(message: string | undefined): string {
  switch (message) {
    case "ResizeObserver loop completed with undelivered notifications.":
    case "ResizeObserver loop limit exceeded":
      return "ResizeObserverLoop";
    default:
      return "NonError";
  }
}

function basename(path: string) {
  const clean = path.split("?", 1)[0]?.split("#", 1)[0] ?? "";
  return clean.slice(clean.lastIndexOf("/") + 1);
}

function fnv1a(value: string) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function recordTelemetry(name: string, fields: TelemetryFields = {}) {
  const duration = finite(fields.durationMs);
  const connection = networkClass();
  const record: TelemetryRecord = {
    name,
    timestampMs: Date.now(),
    ...(duration === undefined ? {} : { durationMs: round(duration) }),
    ...(fields.values ? { values: numericValues(fields.values) } : {}),
    ...(fields.tags ? { tags: stringTags(fields.tags) } : {}),
    ...(connection ? { connection } : {}),
  };
  if (sink) {
    sink(record);
    return;
  }
  if (pending.length >= MAX_PENDING) pending.shift();
  pending.push(record);
}

export function startTelemetrySpan(name: string, tags?: TelemetryFields["tags"]) {
  const started = performance.now();
  let ended = false;
  return (fields: TelemetryFields = {}) => {
    if (ended) return;
    ended = true;
    recordTelemetry(name, {
      ...fields,
      durationMs: performance.now() - started,
      tags: { ...tags, ...fields.tags },
    });
  };
}

export function trackProjectionSequence(sequence: number, started: number, kind: string) {
  if (sequence <= observedProjectionSequence) {
    recordTelemetry("sync.mutation_applied", {
      durationMs: performance.now() - started,
      tags: { kind, ordering: "responseAfterProjection" },
    });
    return;
  }
  pendingProjectionSequences.set(sequence, { started, kind });
  if (pendingProjectionSequences.size > 128) {
    const oldest = pendingProjectionSequences.keys().next().value;
    if (oldest !== undefined) pendingProjectionSequences.delete(oldest);
  }
}

export function observeProjectionSequence(sequence: number) {
  observedProjectionSequence = Math.max(observedProjectionSequence, sequence);
  for (const [target, pending] of pendingProjectionSequences) {
    if (target > observedProjectionSequence) continue;
    pendingProjectionSequences.delete(target);
    recordTelemetry("sync.mutation_applied", {
      durationMs: performance.now() - pending.started,
      tags: { kind: pending.kind, ordering: "projectionAfterResponse" },
    });
  }
}

/** Exports what has been recorded so far, for example before the page may go away. Before the
 * SDK loads this does nothing; buffered events are sent once it does. */
export async function flushTelemetry() {
  await flushSink?.().catch(() => {});
}

/** Starts always-on browser telemetry for a device's page: errors and visibility at once, and
 * the OpenTelemetry SDK with Web Vitals, long animation frames and page metrics after the first
 * paint, once the shell has reported its platform. */
export function installClientTelemetry() {
  if (installed) return;
  installed = true;
  recordConnectNetwork("start");
  document.addEventListener("visibilitychange", () => {
    recordTelemetry("client.visibility", { tags: { state: document.visibilityState } });
    if (document.visibilityState === "hidden") void flushTelemetry();
  });
  window.addEventListener("pagehide", () => void flushTelemetry());
  window.addEventListener("error", (event) =>
    recordTelemetry("client.error", {
      tags: { type: "error", ...errorFingerprint(event.error, event) },
    }),
  );
  window.addEventListener("unhandledrejection", (event) =>
    recordTelemetry("client.error", {
      tags: { type: "unhandledrejection", ...errorFingerprint(event.reason) },
    }),
  );
  void afterFirstPaint()
    .then(() =>
      Promise.race([
        platformKnown,
        new Promise<TelemetryPlatform>((resolve) =>
          window.setTimeout(() => resolve("web"), PLATFORM_WAIT_MS),
        ),
      ]),
    )
    .then(async (platform) => {
      const { observeBrowserSignals, startTelemetrySdk } = await import("./telemetry-sdk");
      const sdk = startTelemetrySdk({ platform });
      setTelemetrySink(sdk.emit, sdk.flush);
      observeBrowserSignals(platform);
    })
    .catch(() => {
      // Telemetry is best effort; a failed chunk load leaves events buffered and bounded.
    });
}

/** Resolves after the page has loaded and painted, when loading the SDK competes with nothing. */
function afterFirstPaint() {
  return new Promise<void>((resolve) => {
    const idle = () => {
      if (typeof window.requestIdleCallback === "function")
        window.requestIdleCallback(() => resolve(), { timeout: 2_000 });
      else window.setTimeout(resolve, 0);
    };
    if (document.readyState === "complete") idle();
    else window.addEventListener("load", idle, { once: true });
  });
}

function numericValues(values: Record<string, number>) {
  return Object.fromEntries(
    Object.entries(values)
      .slice(0, 16)
      .flatMap(([key, value]) => {
        const number = finite(value);
        return number === undefined ? [] : [[key.slice(0, 32), round(number)]];
      }),
  );
}

function stringTags(tags: Record<string, string | number | boolean>) {
  return Object.fromEntries(
    Object.entries(tags)
      .slice(0, 12)
      .map(([key, value]) => [key.slice(0, 32), tagValue(String(value))]),
  );
}

/** Attribute values stay short and single-line: at most 64 UTF-8 bytes without control
 * characters, since receipt codes can be Korean sentences. */
function tagValue(value: string) {
  let text = "";
  let bytes = 0;
  for (const char of value.replace(/\p{Cc}/gu, " ")) {
    const point = char.codePointAt(0) ?? 0;
    const size = point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
    if (bytes + size > 64) break;
    text += char;
    bytes += size;
  }
  return text;
}

function finite(value: number | undefined) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function round(value: number) {
  return Math.round(value * 100) / 100;
}
