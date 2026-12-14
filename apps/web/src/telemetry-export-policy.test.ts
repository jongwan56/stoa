import { ROOT_CONTEXT, SeverityNumber, TraceFlags, trace } from "@opentelemetry/api";
import { JsonMetricsSerializer } from "@opentelemetry/otlp-transformer";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { AggregationTemporality, DataPointType } from "@opentelemetry/sdk-metrics";
import { expect, test } from "vitest";
import { filteredLogSerializer, filteredMetricPayload } from "./telemetry-export-policy";

const privateFields = {
  provider: "codex",
  path: "/private/tree",
  origin: "https://private.example",
  "host.name": "private-host",
  message: "private-message",
  code: "private-error",
  route: "shared",
  bytes: 32,
  kind: "terminalFrame",
};
const safeFields = { route: "shared", bytes: 32, kind: "terminalFrame" };
const resource = resourceFromAttributes(privateFields);
const scope = { name: "stoa-web", attributes: privateFields };

const decoder = new TextDecoder();

test("real SDK log records keep their timestamps and trace through the filtered OTLP JSON serializer", async () => {
  let payload = "";
  const provider = new LoggerProvider({
    resource,
    processors: [
      new SimpleLogRecordProcessor({
        exporter: {
          export(records, done) {
            expect(records[0]?.body).toBe("private-formatted-body");
            expect(Object.getOwnPropertyDescriptor(records[0], "hrTime")).toBeUndefined();
            payload = decoder.decode(filteredLogSerializer.serializeRequest(records));
            done({ code: 0 });
          },
          async forceFlush() {},
          async shutdown() {},
        },
      }),
    ],
  });
  const traceId = "0190f5c27a3b7c1d8e2f123456789abc";
  const spanId = "1234567890abcdef";
  try {
    provider.getLogger("stoa-web").emit({
      timestamp: new Date("2026-12-04T00:00:00.000Z"),
      eventName: "agent.socket_open",
      severityNumber: SeverityNumber.WARN,
      severityText: "WARN",
      body: "private-formatted-body",
      context: trace.setSpanContext(ROOT_CONTEXT, {
        traceId,
        spanId,
        traceFlags: TraceFlags.SAMPLED,
      }),
      attributes: privateFields,
    });
    await provider.forceFlush();
  } finally {
    await provider.shutdown();
  }

  expect(payload).not.toMatch(/private|provider|codex|host\.name|"body"/);
  const batch = JSON.parse(payload);
  const resourceLogs = batch.resourceLogs[0];
  expect(resourceLogs.resource.attributes.map(({ key }: { key: string }) => key)).toEqual(
    Object.keys(safeFields),
  );
  expect(resourceLogs.scopeLogs[0].logRecords[0]).toMatchObject({
    timeUnixNano: "1796342400000000000",
    observedTimeUnixNano: expect.stringMatching(/^[1-9][0-9]+$/),
    eventName: "agent.socket_open",
    traceId,
    spanId,
    attributes: expect.arrayContaining([{ key: "route", value: { stringValue: "shared" } }]),
  });
});

test("the installed metric serializer receives filtered scope, resource, and point dimensions", () => {
  const bytes = JsonMetricsSerializer.serializeRequest(
    filteredMetricPayload({
      resource,
      scopeMetrics: [
        {
          scope,
          metrics: [
            {
              aggregationTemporality: AggregationTemporality.CUMULATIVE,
              dataPointType: DataPointType.GAUGE,
              descriptor: {
                name: "stoa.web.dom.nodes",
                description: "DOM size",
                unit: "1",
                valueType: 0,
              },
              dataPoints: [
                { startTime: [1, 0], endTime: [1, 0], value: 21, attributes: privateFields },
              ],
            },
          ],
        },
      ],
    }),
  );
  const payload = decoder.decode(bytes);
  expect(payload).not.toMatch(/private|provider|codex|host\.name/);
  const metrics = JSON.parse(payload).resourceMetrics[0];
  expect(metrics.resource.attributes.map(({ key }: { key: string }) => key)).toEqual(
    Object.keys(safeFields),
  );
  const point = metrics.scopeMetrics[0].metrics[0].gauge.dataPoints[0];
  expect(point.asInt).toBe(21);
  expect(point.attributes.map(({ key }: { key: string }) => key)).toEqual(Object.keys(safeFields));
});
