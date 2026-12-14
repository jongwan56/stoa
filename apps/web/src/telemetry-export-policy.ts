import type { Attributes } from "@opentelemetry/api";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPExporterBase, type OTLPExporterConfigBase } from "@opentelemetry/otlp-exporter-base";
import { createLegacyOtlpBrowserExportDelegate } from "@opentelemetry/otlp-exporter-base/browser-http";
import { JsonLogsSerializer, LogsExporterMetricsHelper } from "@opentelemetry/otlp-transformer";
import { resourceFromAttributes } from "@opentelemetry/resources";
import type { ReadableLogRecord } from "@opentelemetry/sdk-logs";
import type { MetricData, ResourceMetrics } from "@opentelemetry/sdk-metrics";
import rules from "../../../crates/telemetry/export-attributes.json";

const numbers = new Set(rules.number);
const booleans = new Set(rules.boolean);
const text = new Map(
  Object.entries(rules.text).map(([key, pattern]) => [key, new RegExp(pattern)]),
);
const eventLabel = new RegExp(rules.labels.event);
const scopeLabel = new RegExp(rules.labels.scope);

function matches(pattern: RegExp | undefined, value: string) {
  return pattern?.exec(value)?.[0] === value;
}

function attributes(input: Attributes | undefined): Attributes {
  return Object.fromEntries(
    Object.entries(input ?? {}).filter(([key, value]) => {
      switch (typeof value) {
        case "number":
          return numbers.has(key) && Number.isFinite(value);
        case "boolean":
          return booleans.has(key);
        case "string":
          return value.length <= 128 && matches(text.get(key), value);
        default:
          return false;
      }
    }),
  );
}

function scope<T extends { name: string; version?: string; attributes?: Attributes }>(input: T) {
  return {
    ...input,
    name: matches(scopeLabel, input.name) ? input.name : "",
    version:
      input.version && matches(text.get("service.version"), input.version)
        ? input.version
        : undefined,
    schemaUrl: undefined,
    attributes: attributes(input.attributes),
  };
}

function filteredLog(record: ReadableLogRecord): ReadableLogRecord {
  // SDK LogRecordImpl exposes timestamps and span context as prototype getters.
  return {
    hrTime: record.hrTime,
    hrTimeObserved: record.hrTimeObserved,
    spanContext: record.spanContext,
    severityNumber: record.severityNumber,
    severityText:
      record.severityText && /^(TRACE|DEBUG|INFO|WARN|ERROR|FATAL)$/.test(record.severityText)
        ? record.severityText
        : undefined,
    eventName:
      record.eventName && matches(eventLabel, record.eventName) ? record.eventName : undefined,
    resource: resourceFromAttributes(attributes(record.resource.attributes)),
    instrumentationScope: scope(record.instrumentationScope),
    attributes: attributes(record.attributes),
    droppedAttributesCount: record.droppedAttributesCount,
  };
}

type SerializedLogs = {
  resourceLogs: { scopeLogs: { logRecords: { body?: unknown }[] }[] }[];
};
const decoder = new TextDecoder();
const encoder = new TextEncoder();

export const filteredLogSerializer: typeof JsonLogsSerializer = {
  serializeRequest(records) {
    const bytes = JsonLogsSerializer.serializeRequest(records.map(filteredLog));
    if (!bytes) return undefined;
    // The SDK emits an empty AnyValue for an unset body. Omit the field entirely on the wire.
    const request = JSON.parse(decoder.decode(bytes)) as SerializedLogs;
    for (const resource of request.resourceLogs)
      for (const scope of resource.scopeLogs) for (const log of scope.logRecords) delete log.body;
    return encoder.encode(JSON.stringify(request));
  },
  deserializeResponse: JsonLogsSerializer.deserializeResponse,
};

/** Use the SDK's browser transport with the filtered OTLP JSON serializer. */
export class FilteredLogExporter extends OTLPExporterBase<ReadableLogRecord[]> {
  constructor(config: OTLPExporterConfigBase) {
    super(
      createLegacyOtlpBrowserExportDelegate(
        config,
        filteredLogSerializer,
        "otlp_http_log_exporter",
        LogsExporterMetricsHelper,
        config.selfObsMeterProvider,
        "v1/logs",
        { "Content-Type": "application/json" },
      ),
    );
  }
}

function filterMetric(metric: MetricData): MetricData {
  const dataPoints = metric.dataPoints.map((point) => ({
    ...point,
    attributes: attributes(point.attributes),
  }));
  // The discriminant and each point's value type are unchanged.
  return { ...metric, dataPoints } as MetricData;
}

export function filteredMetricPayload(metrics: ResourceMetrics): ResourceMetrics {
  return {
    resource: resourceFromAttributes(attributes(metrics.resource.attributes)),
    scopeMetrics: metrics.scopeMetrics.map((group) => ({
      scope: scope(group.scope),
      metrics: group.metrics.map(filterMetric),
    })),
  };
}

/** Metric names and units come from instruments, with dimensions filtered before export. */
export class FilteredMetricExporter extends OTLPMetricExporter {
  override export(...[metrics, done]: Parameters<OTLPMetricExporter["export"]>) {
    super.export(filteredMetricPayload(metrics), done);
  }
}
