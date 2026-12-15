/**
 * The OpenTelemetry SDK side of client telemetry, loaded lazily by `telemetry.ts` after the first
 * paint so it stays out of the initial bundle. It exports log records (events) and metrics to the
 * Server's same-origin `/api/otlp/v1/{logs,metrics}` relay, which forwards them to the collector.
 */
import {
  type Context,
  type Logger,
  type Meter,
  ROOT_CONTEXT,
  SeverityNumber,
  TraceFlags,
  trace,
} from "@opentelemetry/api";
import { type Resource, resourceFromAttributes } from "@opentelemetry/resources";
import {
  BatchLogRecordProcessor,
  LoggerProvider,
  type LogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import {
  type IMetricReader,
  MeterProvider,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import { type Metric, onCLS, onFCP, onINP, onLCP, onTTFB } from "web-vitals";
import { agentWidthMeasurements } from "./agent-layout-metrics";
import { readInventory } from "./memory-inventory";
import { nativeWebviewProcessMetrics } from "./native-bridge";
import { observeSidebarSpinners } from "./spinner-diagnostics";
import {
  recordTelemetry,
  type TelemetryPlatform,
  type TelemetryRecord,
  type TelemetrySink,
} from "./telemetry";
import { FilteredLogExporter, FilteredMetricExporter } from "./telemetry-export-policy";
import { WEB_BUILD } from "./versions";

const SCOPE = "stoa-web";
const METRIC_INTERVAL_MS = 60_000;
const LONG_FRAME_MS = 100;
const SCROLL_CONTEXT_MS = 250;

export interface TelemetrySdk {
  emit: TelemetrySink;
  flush(): Promise<void>;
}

export interface TelemetrySdkOptions {
  platform: TelemetryPlatform;
  /** Defaults to the Server relay; tests pass in-memory exporters. */
  logProcessor?: LogRecordProcessor;
  metricReader?: IMetricReader;
}

/** The resource every signal of this page load carries. */
export function telemetryResource(platform: TelemetryPlatform, sessionId: string): Resource {
  return resourceFromAttributes({
    "service.name": "stoa-web",
    "service.namespace": "stoa",
    "service.version": WEB_BUILD.version,
    ...(WEB_BUILD.commit ? { "vcs.ref.head.revision": WEB_BUILD.commit } : {}),
    "deployment.environment.name": import.meta.env.PROD ? "release" : "debug",
    "session.id": sessionId,
    "stoa.client.platform": platform,
  });
}

export function startTelemetrySdk(options: TelemetrySdkOptions): TelemetrySdk {
  const resource = telemetryResource(options.platform, crypto.randomUUID());
  const otlp = (signal: "logs" | "metrics") => ({
    url: `${window.location.origin}/api/otlp/v1/${signal}`,
    headers: { "X-Stoa-Telemetry": "1" },
  });
  const loggerProvider = new LoggerProvider({
    resource,
    processors: [
      options.logProcessor ??
        new BatchLogRecordProcessor({
          exporter: new FilteredLogExporter(otlp("logs")),
          // Exports wake the page at most every 10 s, and only while events are waiting.
          scheduledDelayMillis: 10_000,
          maxQueueSize: 1_024,
          maxExportBatchSize: 256,
          // `telemetry.ts` flushes on hide after recording the visibility change itself.
          disableAutoFlushOnDocumentHide: true,
        }),
    ],
  });
  const meterProvider = new MeterProvider({
    resource,
    readers: [
      options.metricReader ??
        new PeriodicExportingMetricReader({
          exporter: new FilteredMetricExporter(otlp("metrics")),
          exportIntervalMillis: METRIC_INTERVAL_MS,
        }),
    ],
  });
  const logger = loggerProvider.getLogger(SCOPE, WEB_BUILD.version);
  const sdk: TelemetrySdk = {
    emit: (record) => emitTelemetryRecord(logger, record),
    flush: async () => {
      await Promise.all([loggerProvider.forceFlush(), meterProvider.forceFlush()]);
    },
  };
  observePageMetrics(meterProvider.getMeter(SCOPE, WEB_BUILD.version), options.platform);
  return sdk;
}

/** Starts the browser signals that need the SDK: navigation timing, Web Vitals and long
 * animation frames. They report through `recordTelemetry` like every other event. */
export function observeBrowserSignals(platform: TelemetryPlatform) {
  observeSidebarSpinners(platform);
  recordNavigationTiming();
  const vital = (metric: Metric) =>
    recordTelemetry("client.web_vital", {
      values: { value: metric.value },
      tags: { name: metric.name, rating: metric.rating, navigationType: metric.navigationType },
    });
  onLCP(vital);
  onINP(vital);
  onCLS(vital);
  onFCP(vital);
  onTTFB(vital);
  observeLongAnimationFrames();
}

/** Maps a recorded event to a log record: EventName is the event name, attributes are its tags,
 * values and `duration_ms`. An Agent attachment's `trace` UUID becomes the record's TraceId. */
export function emitTelemetryRecord(logger: Logger, record: TelemetryRecord) {
  const { trace: attachment, ...tags } = record.tags ?? {};
  const traceId = attachment ? uuidTraceId(attachment) : null;
  const failure = /(error|failed|failure)$/.test(record.name);
  logger.emit({
    eventName: record.name,
    timestamp: new Date(record.timestampMs),
    severityNumber: failure ? SeverityNumber.ERROR : SeverityNumber.INFO,
    severityText: failure ? "ERROR" : "INFO",
    attributes: {
      ...tags,
      ...(attachment && !traceId ? { trace: attachment } : {}),
      ...record.values,
      ...(record.durationMs === undefined ? {} : { duration_ms: record.durationMs }),
      ...(record.connection ? { connection: record.connection } : {}),
    },
    ...(traceId ? { context: traceContext(traceId) } : {}),
  });
}

function uuidTraceId(value: string) {
  const hex = value.replaceAll("-", "").toLowerCase();
  return /^[0-9a-f]{32}$/.test(hex) && !/^0+$/.test(hex) ? hex : null;
}

/** A context whose span carries `traceId`. The span ID only has to be valid; the TraceId is the
 * join key with the Daemon's and Agent Host's records of the same attachment. */
function traceContext(traceId: string): Context {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  bytes[0] = (bytes[0] ?? 0) | 1;
  const spanId = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return trace.setSpanContext(ROOT_CONTEXT, {
    traceId,
    spanId,
    traceFlags: TraceFlags.SAMPLED,
    isRemote: true,
  });
}

/** Gauges read once per export: the JS heap (Chromium), the DOM size and, in the Desktop
 * shell, the WebView's own processes. */
export function observePageMetrics(meter: Meter, platform: TelemetryPlatform) {
  const memory = (
    performance as Performance & {
      memory?: { usedJSHeapSize: number; totalJSHeapSize: number };
    }
  ).memory;
  if (memory) {
    meter
      .createObservableGauge("stoa.web.js_heap.used", { unit: "By" })
      .addCallback((result) => result.observe(memory.usedJSHeapSize));
    meter
      .createObservableGauge("stoa.web.js_heap.total", { unit: "By" })
      .addCallback((result) => result.observe(memory.totalJSHeapSize));
  }
  meter
    .createObservableGauge("stoa.web.dom.nodes", { unit: "{node}" })
    .addCallback((result) => result.observe(document.getElementsByTagName("*").length));
  meter
    .createObservableGauge("stoa.web.inventory", {
      description: "What the page holds, by kind: counts, and estimated sizes for `*.bytes`",
    })
    .addCallback((result) => {
      for (const [kind, value] of readInventory())
        result.observe(value, { "stoa.inventory.kind": kind });
    });
  const widthReads = meter.createObservableCounter("stoa.web.agent.width_reads", {
    unit: "{read}",
    description: "Synchronous Agent element width reads",
  });
  const widthReadTime = meter.createObservableCounter("stoa.web.agent.width_read_time", {
    unit: "ms",
    description: "Wall time spent reading Agent element widths, including synchronous layout",
  });
  meter.addBatchObservableCallback(
    (result) => {
      for (const [kind, totals] of agentWidthMeasurements()) {
        const attributes = { "stoa.agent.element": kind };
        result.observe(widthReads, totals.count, attributes);
        result.observe(widthReadTime, totals.durationMs, attributes);
      }
    },
    [widthReads, widthReadTime],
  );
  if (platform !== "macos" && platform !== "windows") return;
  const processMemory = meter.createObservableGauge("stoa.webview.process.memory", {
    unit: "By",
    description: "Physical footprint (macOS) or private bytes (Windows) of a WebView process",
  });
  const processCpu = meter.createObservableGauge("stoa.webview.process.cpu", {
    unit: "1",
    description: "CPU time per wall second since the previous sample; one busy core is 1",
  });
  meter.addBatchObservableCallback(
    async (result) => {
      const processes = await nativeWebviewProcessMetrics().catch(() => null);
      for (const process of processes ?? []) {
        const attributes = {
          "process.pid": process.pid,
          "stoa.webview.process.kind": process.kind,
        };
        result.observe(processMemory, process.footprintBytes ?? process.residentBytes, attributes);
        if (process.cpu !== null) result.observe(processCpu, process.cpu, attributes);
      }
    },
    [processMemory, processCpu],
  );
}

/** Page load phases from the Navigation Timing entry: server wait, parse and full load. */
function recordNavigationTiming() {
  const entry = performance.getEntriesByType("navigation")[0] as
    | PerformanceNavigationTiming
    | undefined;
  if (!entry) return;
  const cached = entry.transferSize === 0 && entry.decodedBodySize > 0;
  recordTelemetry("client.navigation", {
    durationMs: entry.loadEventEnd || entry.domContentLoadedEventEnd,
    values: {
      ttfbMs: entry.responseStart,
      domContentLoadedMs: entry.domContentLoadedEventEnd,
      loadMs: entry.loadEventEnd,
      transferBytes: entry.transferSize,
    },
    tags: { type: entry.type, kind: cached ? "cache" : "network" },
  });
}

interface LongAnimationFrameTiming extends PerformanceEntry {
  blockingDuration: number;
}

/** Reports animation frames of at least 100 ms, noting whether the user was scrolling. Browsers
 * without Long Animation Frames timing report none. */
function observeLongAnimationFrames() {
  if (!PerformanceObserver.supportedEntryTypes?.includes("long-animation-frame")) return;
  const scrolls: number[] = [];
  window.addEventListener(
    "scroll",
    () => {
      const now = performance.now();
      while (scrolls.length > 0 && (scrolls[0] ?? 0) < now - 2_000) scrolls.shift();
      if (scrolls.length < 64) scrolls.push(now);
    },
    { capture: true, passive: true },
  );
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as LongAnimationFrameTiming[]) {
        if (entry.duration < LONG_FRAME_MS) continue;
        const end = entry.startTime + entry.duration;
        const scrolled = scrolls.some(
          (at) => at >= entry.startTime - SCROLL_CONTEXT_MS && at <= end + SCROLL_CONTEXT_MS,
        );
        recordTelemetry("client.long_animation_frame", {
          durationMs: entry.duration,
          values: { blockingDuration: entry.blockingDuration, atMs: entry.startTime },
          tags: { scroll: scrolled },
        });
      }
    }).observe({ type: "long-animation-frame", buffered: true });
  } catch {
    // Long Animation Frames timing is optional in embedded WebViews.
  }
}
