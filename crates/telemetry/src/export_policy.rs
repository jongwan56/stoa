//! Last-mile filter for every Rust OTLP/HTTP export, before network IO.
use std::{
    collections::{HashMap, HashSet},
    io::{Read, Write},
    sync::LazyLock,
};

use flate2::{Compression, write::GzEncoder};
use http::header;
use opentelemetry_http::{Bytes, HttpClient, HttpError, Request, Response};
use opentelemetry_proto::tonic::{
    collector::{
        logs::v1::ExportLogsServiceRequest, metrics::v1::ExportMetricsServiceRequest,
        trace::v1::ExportTraceServiceRequest,
    },
    common::v1::{InstrumentationScope, KeyValue, any_value::Value},
    metrics::v1::{Exemplar, metric::Data},
    resource::v1::Resource,
};
use prost::Message;
use regex::Regex;
use serde::Deserialize;

#[derive(Deserialize)]
struct Rules {
    number: HashSet<String>,
    boolean: HashSet<String>,
    text: HashMap<String, String>,
    labels: Labels,
}

#[derive(Deserialize)]
struct Labels {
    event: String,
    scope: String,
    span: String,
}

struct Policy {
    number: HashSet<String>,
    boolean: HashSet<String>,
    text: HashMap<String, Regex>,
    event: Regex,
    scope: Regex,
    span: Regex,
}

fn pattern(pattern: &str) -> Regex {
    Regex::new(pattern).expect("OTLP export pattern is valid")
}

static RULES: LazyLock<Policy> = LazyLock::new(|| {
    let Rules {
        number,
        boolean,
        text,
        labels,
    } = serde_json::from_str(include_str!("../export-attributes.json"))
        .expect("OTLP attribute rules are valid JSON");
    Policy {
        number,
        boolean,
        text: text
            .into_iter()
            .map(|(key, value)| (key, pattern(&value)))
            .collect(),
        event: pattern(&labels.event),
        scope: pattern(&labels.scope),
        span: pattern(&labels.span),
    }
});

fn attributes(values: &mut Vec<KeyValue>) {
    let rules = &*RULES;
    values.retain(
        |attr| match attr.value.as_ref().and_then(|value| value.value.as_ref()) {
            Some(Value::IntValue(_)) => rules.number.contains(&attr.key),
            Some(Value::DoubleValue(value)) => {
                value.is_finite() && rules.number.contains(&attr.key)
            }
            Some(Value::BoolValue(_)) => rules.boolean.contains(&attr.key),
            Some(Value::StringValue(value)) => {
                value.len() <= 128
                    && rules
                        .text
                        .get(&attr.key)
                        .is_some_and(|pattern| pattern.is_match(value))
            }
            _ => false,
        },
    );
}

fn resource_attributes(resource: &mut Option<Resource>) {
    if let Some(resource) = resource {
        attributes(&mut resource.attributes);
        resource.entity_refs.clear();
    }
}

fn scope_attributes(scope: &mut Option<InstrumentationScope>) {
    if let Some(scope) = scope {
        attributes(&mut scope.attributes);
        if !RULES.scope.is_match(&scope.name) {
            scope.name.clear();
        }
        if !RULES.text["service.version"].is_match(&scope.version) {
            scope.version.clear();
        }
    }
}

fn exemplars(values: &mut [Exemplar]) {
    for value in values {
        attributes(&mut value.filtered_attributes);
    }
}

fn logs(batch: &mut ExportLogsServiceRequest) {
    for resource in &mut batch.resource_logs {
        resource.schema_url.clear();
        resource_attributes(&mut resource.resource);
        for scope in &mut resource.scope_logs {
            scope.schema_url.clear();
            scope_attributes(&mut scope.scope);
            for record in &mut scope.log_records {
                attributes(&mut record.attributes);
                record.body = None;
                if !RULES.event.is_match(&record.event_name) {
                    record.event_name.clear();
                }
                if !matches!(
                    record.severity_text.as_str(),
                    "TRACE" | "DEBUG" | "INFO" | "WARN" | "ERROR" | "FATAL"
                ) {
                    record.severity_text.clear();
                }
            }
        }
    }
}

fn traces(batch: &mut ExportTraceServiceRequest) {
    for resource in &mut batch.resource_spans {
        resource.schema_url.clear();
        resource_attributes(&mut resource.resource);
        for scope in &mut resource.scope_spans {
            scope.schema_url.clear();
            scope_attributes(&mut scope.scope);
            for span in &mut scope.spans {
                span.trace_state.clear();
                if !RULES.span.is_match(&span.name) {
                    span.name.clear();
                }
                if let Some(status) = &mut span.status {
                    status.message.clear();
                }
                attributes(&mut span.attributes);
                for event in &mut span.events {
                    // The tracing bridge may use its formatted message as the span event name.
                    event.name = "event".into();
                    attributes(&mut event.attributes);
                }
                for link in &mut span.links {
                    link.trace_state.clear();
                    attributes(&mut link.attributes);
                }
            }
        }
    }
}

fn metrics(batch: &mut ExportMetricsServiceRequest) {
    macro_rules! points {
        ($metric:expr) => {
            for point in &mut $metric.data_points {
                attributes(&mut point.attributes);
                exemplars(&mut point.exemplars);
            }
        };
    }
    for resource in &mut batch.resource_metrics {
        resource.schema_url.clear();
        resource_attributes(&mut resource.resource);
        for scope in &mut resource.scope_metrics {
            scope.schema_url.clear();
            scope_attributes(&mut scope.scope);
            for metric in &mut scope.metrics {
                attributes(&mut metric.metadata);
                match &mut metric.data {
                    Some(Data::Gauge(metric)) => points!(metric),
                    Some(Data::Sum(metric)) => points!(metric),
                    Some(Data::Histogram(metric)) => points!(metric),
                    Some(Data::ExponentialHistogram(metric)) => points!(metric),
                    Some(Data::Summary(metric)) => {
                        for point in &mut metric.data_points {
                            attributes(&mut point.attributes);
                        }
                    }
                    None => {}
                }
            }
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub(crate) enum Signal {
    Logs,
    Traces,
    Metrics,
}

fn clean<M: Message + Default>(
    bytes: Bytes,
    sanitize: fn(&mut M),
) -> Result<Vec<u8>, prost::DecodeError> {
    let mut batch = M::decode(bytes)?;
    sanitize(&mut batch);
    Ok(batch.encode_to_vec())
}

#[derive(Debug)]
pub(crate) struct FilteredClient {
    client: reqwest::blocking::Client,
    signal: Signal,
}

impl FilteredClient {
    pub(crate) fn new(client: reqwest::blocking::Client, signal: Signal) -> Self {
        Self { client, signal }
    }
}

#[async_trait::async_trait]
impl HttpClient for FilteredClient {
    async fn send_bytes(&self, request: Request<Bytes>) -> Result<Response<Bytes>, HttpError> {
        let (mut parts, body) = request.into_parts();
        let body = if parts
            .headers
            .get(header::CONTENT_ENCODING)
            .is_some_and(|value| value == "gzip")
        {
            let mut decoded = Vec::new();
            flate2::read::GzDecoder::new(body.as_ref()).read_to_end(&mut decoded)?;
            decoded.into()
        } else {
            body
        };
        let sanitized = match self.signal {
            Signal::Logs => clean(body, logs)?,
            Signal::Traces => clean(body, traces)?,
            Signal::Metrics => clean(body, metrics)?,
        };
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(&sanitized)?;
        parts.headers.remove(header::CONTENT_LENGTH);
        parts.headers.insert(
            header::CONTENT_ENCODING,
            header::HeaderValue::from_static("gzip"),
        );
        self.client
            .send_bytes(Request::from_parts(parts, encoder.finish()?.into()))
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use opentelemetry_proto::tonic::{
        common::v1::AnyValue,
        logs::v1::{LogRecord, ResourceLogs, ScopeLogs},
        metrics::v1::{Gauge, Metric, NumberDataPoint, ResourceMetrics, ScopeMetrics},
        trace::v1::{
            ResourceSpans, ScopeSpans, Span, Status,
            span::{Event, Link},
        },
    };

    fn value(value: Value) -> AnyValue {
        AnyValue { value: Some(value) }
    }

    fn string(key: &str, text: &str) -> KeyValue {
        KeyValue {
            key: key.into(),
            value: Some(value(Value::StringValue(text.into()))),
            ..Default::default()
        }
    }

    fn fields() -> Vec<KeyValue> {
        vec![
            string("provider", "codex"),
            string("host.name", "private-host"),
            string("path", "/private/work"),
            string("origin", "https://private.example"),
            string("error", "private-provider-message"),
            string("code", "private-message"),
            string("kind", "terminalFrame"),
            string("route", "webrtc"),
        ]
    }

    fn assert_only_safe_fields(fields: &[KeyValue]) {
        assert_eq!(
            fields,
            [string("kind", "terminalFrame"), string("route", "webrtc")]
        );
    }

    fn assert_safe_wire(bytes: &[u8]) {
        let payload = String::from_utf8_lossy(bytes);
        for value in [
            "private",
            "provider",
            "codex",
            "host.name",
            "origin",
            "schema.example",
        ] {
            assert!(!payload.contains(value), "export retained {value}");
        }
    }

    #[test]
    fn log_payload_drops_free_text_and_filters_record_scope_and_resource() {
        let input = ExportLogsServiceRequest {
            resource_logs: vec![ResourceLogs {
                resource: Some(Resource {
                    attributes: fields(),
                    ..Default::default()
                }),
                schema_url: "https://schema.example".into(),
                scope_logs: vec![ScopeLogs {
                    scope: Some(InstrumentationScope {
                        name: "stoa-daemon".into(),
                        attributes: fields(),
                        ..Default::default()
                    }),
                    log_records: vec![
                        LogRecord {
                            event_name: "daemon.error".into(),
                            severity_text: "WARN".into(),
                            body: Some(value(Value::StringValue("private-message".into()))),
                            attributes: fields(),
                            ..Default::default()
                        },
                        LogRecord {
                            event_name: "event apps/private/file.rs:12".into(),
                            ..Default::default()
                        },
                    ],
                    ..Default::default()
                }],
            }],
        };
        let payload = clean(input.encode_to_vec().into(), logs).unwrap();
        assert_safe_wire(&payload);
        let exported = ExportLogsServiceRequest::decode(payload.as_slice()).unwrap();
        let resource = &exported.resource_logs[0];
        let scope = &resource.scope_logs[0];
        let record = &scope.log_records[0];
        assert_eq!(record.event_name, "daemon.error");
        assert_eq!(record.severity_text, "WARN");
        assert!(record.body.is_none());
        assert!(scope.log_records[1].event_name.is_empty());
        assert_only_safe_fields(&record.attributes);
        assert_only_safe_fields(&scope.scope.as_ref().unwrap().attributes);
        assert_only_safe_fields(&resource.resource.as_ref().unwrap().attributes);
    }

    #[test]
    fn runbook_attachment_timings_and_results_survive_wire_filtering() {
        let runbook = std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../docs/operations/telemetry.md"),
        )
        .unwrap();
        let documented_timings = pattern(r"(?m)^- `([A-Za-z]+Ms)`:")
            .captures_iter(&runbook)
            .map(|capture| capture[1].to_owned())
            .collect::<Vec<_>>();
        assert_eq!(documented_timings.len(), 6);
        let names_in_queries = pattern(r"Attributes\['([a-zA-Z0-9_.]+)'\]");
        for capture in names_in_queries.captures_iter(&runbook) {
            let name = &capture[1];
            assert!(
                RULES.number.contains(name)
                    || RULES.boolean.contains(name)
                    || RULES.text.contains_key(name),
                "runbook queries filtered attribute {name}",
            );
        }
        let labels = pattern(r"`([a-zA-Z0-9_.]+)=([a-zA-Z0-9_|.-]+)`");
        for capture in labels.captures_iter(&runbook) {
            let name = &capture[1];
            if name == "telemetry.client" {
                // The collector adds this trusted field after export.
                continue;
            }
            for value in capture[2].split('|') {
                assert!(
                    RULES
                        .text
                        .get(name)
                        .is_some_and(|rule| rule.is_match(value)),
                    "runbook documents filtered tag {name}={value}",
                );
            }
        }
        for result in ["snapshot", "workspaceReady"] {
            let mut values = documented_timings
                .iter()
                .map(|name| KeyValue {
                    key: name.clone(),
                    value: Some(value(Value::DoubleValue(12.0))),
                    ..Default::default()
                })
                .collect::<Vec<_>>();
            values.push(string("result", result));
            let mut batch = ExportLogsServiceRequest {
                resource_logs: vec![ResourceLogs {
                    scope_logs: vec![ScopeLogs {
                        log_records: vec![LogRecord {
                            event_name: "server.agent_attach".into(),
                            attributes: values.clone(),
                            ..Default::default()
                        }],
                        ..Default::default()
                    }],
                    ..Default::default()
                }],
            };
            logs(&mut batch);
            assert_eq!(
                batch.resource_logs[0].scope_logs[0].log_records[0].attributes,
                values
            );
        }
    }

    #[test]
    fn span_payload_filters_links_events_and_status_messages() {
        let input = ExportTraceServiceRequest {
            resource_spans: vec![ResourceSpans {
                scope_spans: vec![ScopeSpans {
                    spans: vec![Span {
                        name: "request".into(),
                        attributes: fields(),
                        trace_state: "private".into(),
                        status: Some(Status {
                            message: "private-error".into(),
                            code: 2,
                        }),
                        events: vec![Event {
                            name: "private-message".into(),
                            attributes: fields(),
                            ..Default::default()
                        }],
                        links: vec![Link {
                            trace_state: "private".into(),
                            attributes: fields(),
                            ..Default::default()
                        }],
                        ..Default::default()
                    }],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        };
        let payload = clean(input.encode_to_vec().into(), traces).unwrap();
        assert_safe_wire(&payload);
        let exported = ExportTraceServiceRequest::decode(payload.as_slice()).unwrap();
        let span = &exported.resource_spans[0].scope_spans[0].spans[0];
        assert_eq!(span.name, "request");
        assert_eq!(span.status.as_ref().unwrap().code, 2);
        assert!(span.status.as_ref().unwrap().message.is_empty());
        assert_only_safe_fields(&span.attributes);
        assert_only_safe_fields(&span.events[0].attributes);
        assert_only_safe_fields(&span.links[0].attributes);
    }

    #[test]
    fn metric_payload_filters_point_dimensions_and_exemplars() {
        let input = ExportMetricsServiceRequest {
            resource_metrics: vec![ResourceMetrics {
                scope_metrics: vec![ScopeMetrics {
                    metrics: vec![Metric {
                        name: "stoa.process.memory.usage".into(),
                        data: Some(Data::Gauge(Gauge {
                            data_points: vec![NumberDataPoint {
                                attributes: fields(),
                                exemplars: vec![Exemplar {
                                    filtered_attributes: fields(),
                                    ..Default::default()
                                }],
                                ..Default::default()
                            }],
                        })),
                        metadata: fields(),
                        ..Default::default()
                    }],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        };
        let payload = clean(input.encode_to_vec().into(), metrics).unwrap();
        assert_safe_wire(&payload);
        let exported = ExportMetricsServiceRequest::decode(payload.as_slice()).unwrap();
        let metric = &exported.resource_metrics[0].scope_metrics[0].metrics[0];
        assert_only_safe_fields(&metric.metadata);
        let Some(Data::Gauge(gauge)) = &metric.data else {
            panic!("expected exported gauge")
        };
        assert_only_safe_fields(&gauge.data_points[0].attributes);
        assert_only_safe_fields(&gauge.data_points[0].exemplars[0].filtered_attributes);
    }
}
