// @vitest-environment jsdom
import { SeverityNumber } from "@opentelemetry/api";
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { measureAgentWidth } from "./agent-layout-metrics";
import {
  errorFingerprint,
  recordConnectNetwork,
  recordTelemetry,
  setTelemetrySink,
  startTransportOpen,
  type TelemetryRecord,
} from "./telemetry";
import { emitTelemetryRecord, observePageMetrics, telemetryResource } from "./telemetry-sdk";

const nativeMetrics = vi.hoisted(() => vi.fn());
vi.mock("./native-bridge", () => ({ nativeWebviewProcessMetrics: nativeMetrics }));

let records: TelemetryRecord[];
beforeEach(() => {
  records = [];
  setTelemetrySink((record) => records.push(record));
});
afterEach(() => {
  setTelemetrySink(null);
  vi.unstubAllGlobals();
});

function exported(...input: TelemetryRecord[]) {
  const exporter = new InMemoryLogRecordExporter();
  const provider = new LoggerProvider({
    resource: telemetryResource("macos", "session"),
    processors: [new SimpleLogRecordProcessor({ exporter })],
  });
  const logger = provider.getLogger("test");
  for (const record of input) emitTelemetryRecord(logger, record);
  return exporter.getFinishedLogRecords();
}

test("records bounded numeric telemetry without application content", () => {
  recordTelemetry("terminal.input_echo", {
    durationMs: 12.345,
    values: { bytes: 42, invalid: Number.NaN },
    tags: { route: "webrtc" },
  });
  expect(records).toEqual([
    expect.objectContaining({
      name: "terminal.input_echo",
      durationMs: 12.35,
      values: { bytes: 42 },
      tags: { route: "webrtc" },
    }),
  ]);
});

test("events recorded before the SDK loads wait in a bounded buffer", () => {
  setTelemetrySink(null);
  for (let index = 0; index < 300; index += 1)
    recordTelemetry("agent.ready", { values: { index } });
  setTelemetrySink((record) => records.push(record));
  expect(records).toHaveLength(256);
  expect(records[0]?.values).toEqual({ index: 44 });
  expect(records.at(-1)?.values).toEqual({ index: 299 });
});

test("tag values stay within 64 bytes without control characters", () => {
  const code = "Agent Host를 업데이트하는 중입니다. 잠시 후 다시 보내주세요.";
  recordTelemetry("agent.command_receipt", { tags: { code, command: "send\nnow" } });
  const tags = records[0]?.tags ?? {};
  const bytes = (value: string) => new TextEncoder().encode(value).length;
  expect(bytes(tags.code ?? "")).toBeLessThanOrEqual(64);
  expect(code.startsWith(tags.code ?? "-")).toBe(true);
  expect(bytes(tags.code ?? "") + 3).toBeGreaterThan(64);
  expect(tags.command).toBe("send now");
});

test("events become OpenTelemetry log records with the event name and flat attributes", () => {
  const [record] = exported({
    name: "terminal.input_echo",
    timestampMs: 1_700_000_000_000,
    durationMs: 12.35,
    values: { bytes: 42 },
    tags: { route: "webrtc" },
    connection: "wifi",
  });
  expect(record?.eventName).toBe("terminal.input_echo");
  expect(record?.severityNumber).toBe(SeverityNumber.INFO);
  expect(record?.attributes).toEqual({
    route: "webrtc",
    bytes: 42,
    duration_ms: 12.35,
    connection: "wifi",
  });
  expect(record?.hrTime[0]).toBe(1_700_000_000);
  expect(record?.resource.attributes).toMatchObject({
    "service.name": "stoa-web",
    "service.namespace": "stoa",
    "session.id": "session",
    "stoa.client.platform": "macos",
    "deployment.environment.name": "debug",
  });
});

test("failures are errors and an attachment's UUID becomes the record's TraceId", () => {
  const attachment = "0190f5c2-7a3b-7c1d-8e2f-123456789abc";
  const [error, attach, invalid] = exported(
    { name: "agent.event_error", timestampMs: Date.now(), tags: { trace: attachment } },
    { name: "agent.attach", timestampMs: Date.now(), tags: { trace: attachment, kind: "file" } },
    { name: "download.query_failed", timestampMs: Date.now(), tags: { trace: "not-a-uuid" } },
  );
  expect(error?.severityNumber).toBe(SeverityNumber.ERROR);
  expect(attach?.severityNumber).toBe(SeverityNumber.INFO);
  expect(attach?.spanContext?.traceId).toBe("0190f5c27a3b7c1d8e2f123456789abc");
  expect(attach?.spanContext?.spanId).toMatch(/^[0-9a-f]{16}$/);
  expect(attach?.attributes).toEqual({ kind: "file" });
  expect(invalid?.severityNumber).toBe(SeverityNumber.ERROR);
  expect(invalid?.spanContext).toBeUndefined();
  expect(invalid?.attributes).toEqual({ trace: "not-a-uuid" });
});

test("page metrics include Agent width reads and the Desktop WebView processes", async () => {
  nativeMetrics.mockResolvedValue([
    { pid: 41, kind: "webContent", residentBytes: 100, footprintBytes: 300, cpu: 0.25 },
    { pid: 42, kind: "gpu", residentBytes: 50, footprintBytes: null, cpu: null },
  ]);
  document.body.innerHTML = "<div><span></span></div>";
  const box = document.createElement("div");
  const read = vi.spyOn(box, "getBoundingClientRect").mockReturnValue({ width: 42 } as DOMRect);
  const clock = vi.spyOn(performance, "now");
  for (const [kind, ms] of [
    ["historyColumn", 2],
    ["composerToolbar", 3],
    ["historyColumn", 4],
  ] as const) {
    clock.mockReturnValueOnce(10).mockReturnValueOnce(10 + ms);
    expect(measureAgentWidth(box, kind)).toBe(42);
  }
  clock.mockRestore();
  expect(read).toHaveBeenCalledTimes(3);
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 });
  const provider = new MeterProvider({ readers: [reader] });
  observePageMetrics(provider.getMeter("test"), "macos");
  await provider.forceFlush();
  const metrics = Object.fromEntries(
    exporter
      .getMetrics()
      .flatMap((batch) => batch.scopeMetrics.flatMap((scope) => scope.metrics))
      .map((metric) => [
        metric.descriptor.name,
        metric.dataPoints.map((point) => [point.attributes, point.value]),
      ]),
  );
  expect(metrics["stoa.web.agent.width_reads"]).toEqual([
    [{ "stoa.agent.element": "historyColumn" }, 2],
    [{ "stoa.agent.element": "composerToolbar" }, 1],
  ]);
  expect(metrics["stoa.web.agent.width_read_time"]).toEqual([
    [{ "stoa.agent.element": "historyColumn" }, 6],
    [{ "stoa.agent.element": "composerToolbar" }, 3],
  ]);
  expect(metrics["stoa.web.dom.nodes"]).toEqual([[{}, 5]]);
  expect(metrics["stoa.webview.process.memory"]).toEqual([
    [{ "process.pid": 41, "stoa.webview.process.kind": "webContent" }, 300],
    [{ "process.pid": 42, "stoa.webview.process.kind": "gpu" }, 50],
  ]);
  expect(metrics["stoa.webview.process.cpu"]).toEqual([
    [{ "process.pid": 41, "stoa.webview.process.kind": "webContent" }, 0.25],
  ]);
  await provider.shutdown();
});

test("error fingerprints identify the failure class and frame without the message", () => {
  const error = new TypeError("Cannot read properties of undefined (reading 'secret prompt')");
  error.stack = [
    "TypeError: Cannot read properties of undefined (reading 'secret prompt')",
    "    at renderTurn (https://stoa.example.com/assets/index-DT0dYj7O.js?v=1:123:45)",
    "    at commitRoot (https://stoa.example.com/assets/vendor.js:9:9)",
  ].join("\n");
  const fingerprint = errorFingerprint(error);
  expect(fingerprint).toEqual({
    kind: "TypeError",
    source: "index-DT0dYj7O.js:123:45",
    code: expect.stringMatching(/^[0-9a-f]{8}$/),
  });
  expect(JSON.stringify(fingerprint)).not.toContain("secret");
  expect(errorFingerprint(error).code).toBe(fingerprint.code);

  const located = errorFingerprint(undefined, {
    filename: "https://stoa.example.com/assets/terminal-surface-CZrTNH60.js",
    lineno: 7,
    colno: 3,
  });
  expect(located.kind).toBe("NonError");
  expect(located.source).toBe("terminal-surface-CZrTNH60.js:7:3");
  expect(located.code).not.toBe(fingerprint.code);

  expect(errorFingerprint("string rejection").kind).toBe("NonError:string");
});

test("identifies browser resize delivery limits without exporting error messages", () => {
  const location = { filename: "https://stoa.example.com/", lineno: 0, colno: 0 };
  const resize = errorFingerprint(null, {
    ...location,
    message: "ResizeObserver loop completed with undelivered notifications.",
  });
  expect(resize.kind).toBe("ResizeObserverLoop");
  expect(
    errorFingerprint(undefined, { ...location, message: "ResizeObserver loop limit exceeded" }),
  ).toEqual(resize);
  const opaque = errorFingerprint(null, { ...location, message: "Private application content" });
  expect(opaque.kind).toBe("NonError");
  expect(opaque.code).not.toBe(resize.code);
  expect(JSON.stringify(opaque)).not.toContain("Private application content");
});

test("records how the first API response after a resume reached the Server", () => {
  let deliver: PerformanceObserverCallback | undefined;
  const disconnect = vi.fn();
  class Observer {
    constructor(callback: PerformanceObserverCallback) {
      deliver = callback;
    }
    observe() {}
    disconnect = disconnect;
  }
  vi.stubGlobal("PerformanceObserver", Observer);
  vi.stubGlobal("window", {
    location: { origin: "https://stoa.test" },
    setTimeout,
    clearTimeout,
    PerformanceObserver: Observer,
  });
  recordConnectNetwork("resume");
  const entry = (name: string, timing: Partial<PerformanceResourceTiming> = {}) => ({
    name,
    duration: 120,
    nextHopProtocol: "h3",
    startTime: 5,
    domainLookupStart: 10,
    domainLookupEnd: 10,
    connectStart: 10,
    connectEnd: 10,
    secureConnectionStart: 0,
    requestStart: 11,
    responseStart: 100,
    ...timing,
  });
  deliver?.(
    {
      getEntries: () => [
        entry("https://stoa.test/assets/app.js"),
        entry("https://stoa.test/api/bootstrap", {
          nextHopProtocol: "http/1.1",
          domainLookupEnd: 25,
          connectStart: 25,
          connectEnd: 90,
          secureConnectionStart: 40,
        }),
      ],
    } as unknown as PerformanceObserverEntryList,
    {} as PerformanceObserver,
  );
  expect(disconnect).toHaveBeenCalledOnce();
  expect(records).toEqual([
    expect.objectContaining({
      name: "client.connect_network",
      durationMs: 120,
      tags: { kind: "resume", protocol: "http/1.1", reused: "false" },
      values: { atMs: 5, dnsMs: 15, connectMs: 65, tlsMs: 50, waitMs: 89 },
    }),
  ]);
  expect(JSON.stringify(records)).not.toContain("bootstrap");
});

test("times a physical WebSocket once, from creation to its outcome", () => {
  const end = startTransportOpen("agents", "shared");
  end("timeout");
  end("open");
  expect(records).toEqual([
    expect.objectContaining({
      name: "client.transport_open",
      durationMs: expect.any(Number),
      values: { atMs: expect.any(Number) },
      tags: { type: "agents", route: "shared", result: "timeout" },
    }),
  ]);
});
