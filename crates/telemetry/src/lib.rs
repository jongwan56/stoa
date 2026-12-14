//! OpenTelemetry export shared by the Server and the Daemon.
//!
//! One call to [`Telemetry::start`] installs the global tracer, meter and logger providers, which
//! export OTLP/HTTP protobuf to the configured base URL. [`Telemetry::layer`] connects the
//! process's existing `tracing` subscriber: spans become traces and warnings and errors become
//! log records. Instrumentation code uses `opentelemetry::global` and never sees the exporter.
//!
//! Export runs on SDK background threads with bounded queues. A collector outage drops
//! telemetry; it never blocks or fails application work.

pub mod process;
#[cfg(feature = "testing")]
pub mod testing;

use std::{
    collections::HashMap,
    error::Error,
    sync::OnceLock,
    time::{Duration, SystemTime},
};

use opentelemetry::{
    Key, KeyValue, SpanId, TraceFlags, TraceId, global,
    logs::{AnyValue, LogRecord as _, Logger as _, LoggerProvider as _, Severity},
    trace::TracerProvider as _,
};
use opentelemetry_appender_tracing::layer::OpenTelemetryTracingBridge;
use opentelemetry_otlp::{
    LogExporter, MetricExporter, Protocol, SpanExporter, WithExportConfig, WithHttpConfig,
};
use opentelemetry_sdk::{
    Resource,
    logs::{SdkLogger, SdkLoggerProvider},
    metrics::{PeriodicReader, SdkMeterProvider, Temporality},
    propagation::TraceContextPropagator,
    resource::TelemetryResourceDetector,
    trace::SdkTracerProvider,
};
use tracing::{Level, Subscriber};
use tracing_subscriber::{
    Layer,
    filter::{LevelFilter, Targets},
    registry::LookupSpan,
};

mod export_policy;

use export_policy::{FilteredClient, Signal};

/// How often metrics are read and exported.
pub const METRIC_INTERVAL: Duration = Duration::from_secs(60);
const EXPORT_TIMEOUT: Duration = Duration::from_secs(10);
/// Longest [`Telemetry::shutdown`] waits, within container and service-manager stop grace periods.
pub const SHUTDOWN_LIMIT: Duration = Duration::from_secs(5);

/// `tracing` target prefix for events that stay in local logs and are never exported, such as
/// third-party output that can carry conversation content: `tracing::warn!(target:
/// "stoa_local::provider", ...)`. Local filters such as `stoa=info` still match it.
pub const LOCAL_ONLY_TARGET: &str = "stoa_local";

/// Process identity and destination of one exporting process.
pub struct Settings {
    /// `service.name`, such as `stoa-server` or `stoa-daemon`.
    pub service_name: &'static str,
    pub service_version: String,
    /// Build commit, recorded as `vcs.ref.head.revision`.
    pub commit: Option<String>,
    /// `deployment.environment.name`: `release` or `debug`.
    pub environment: &'static str,
    /// OTLP/HTTP base URL. `/v1/traces`, `/v1/logs` and `/v1/metrics` are appended.
    pub endpoint: String,
    /// Extra request headers, such as `Authorization`.
    pub headers: HashMap<String, String>,
    /// Additional resource attributes.
    pub attributes: Vec<KeyValue>,
}

impl Settings {
    /// `release` for optimized builds, `debug` otherwise.
    pub fn build_environment() -> &'static str {
        if cfg!(debug_assertions) {
            "debug"
        } else {
            "release"
        }
    }
}

/// The installed providers. Keep it alive for the life of the process and call
/// [`Telemetry::shutdown`] before exit to flush what is still queued.
pub struct Telemetry {
    service_name: &'static str,
    tracer: SdkTracerProvider,
    meter: SdkMeterProvider,
    logger: SdkLoggerProvider,
}

impl Telemetry {
    /// Builds the exporters and installs the global providers and W3C trace-context propagator.
    pub fn start(settings: Settings) -> Result<Self, Box<dyn Error + Send + Sync>> {
        let endpoint = settings.endpoint.trim_end_matches('/').to_owned();
        let mut attributes = vec![
            KeyValue::new("service.namespace", "stoa"),
            KeyValue::new("service.version", settings.service_version),
            KeyValue::new("deployment.environment.name", settings.environment),
        ];
        if let Some(commit) = settings.commit {
            attributes.push(KeyValue::new("vcs.ref.head.revision", commit));
        }
        attributes.extend(settings.attributes);
        let resource = Resource::builder_empty()
            .with_detector(Box::new(TelemetryResourceDetector))
            .with_service_name(settings.service_name)
            .with_attributes(attributes)
            .build();

        // Daemons and Agent Hosts initialize telemetry inside Tokio. The blocking client must
        // create its internal runtime outside that async context, even in debug builds.
        let client = std::thread::Builder::new()
            .name("stoa-telemetry-client".into())
            .spawn(|| {
                reqwest::blocking::Client::builder()
                    .timeout(EXPORT_TIMEOUT)
                    .build()
            })?
            .join()
            .map_err(|_| std::io::Error::other("OTLP client initialization panicked"))??;
        let spans = SpanExporter::builder()
            .with_http()
            .with_protocol(Protocol::HttpBinary)
            .with_endpoint(format!("{endpoint}/v1/traces"))
            .with_timeout(EXPORT_TIMEOUT)
            .with_http_client(FilteredClient::new(client.clone(), Signal::Traces))
            .with_headers(settings.headers.clone())
            .build()?;
        let logs = LogExporter::builder()
            .with_http()
            .with_protocol(Protocol::HttpBinary)
            .with_endpoint(format!("{endpoint}/v1/logs"))
            .with_timeout(EXPORT_TIMEOUT)
            .with_http_client(FilteredClient::new(client.clone(), Signal::Logs))
            .with_headers(settings.headers.clone())
            .build()?;
        // Delta: each exported point counts only its own interval, so ClickHouse sums of
        // histogram `Count`/`Sum` and counters are plain totals. Gauges are unaffected.
        let metrics = MetricExporter::builder()
            .with_http()
            .with_temporality(Temporality::Delta)
            .with_protocol(Protocol::HttpBinary)
            .with_endpoint(format!("{endpoint}/v1/metrics"))
            .with_timeout(EXPORT_TIMEOUT)
            .with_http_client(FilteredClient::new(client, Signal::Metrics))
            .with_headers(settings.headers)
            .build()?;

        let tracer = SdkTracerProvider::builder()
            .with_resource(resource.clone())
            .with_batch_exporter(spans)
            .build();
        let logger = SdkLoggerProvider::builder()
            .with_resource(resource.clone())
            .with_batch_exporter(logs)
            .build();
        let meter = SdkMeterProvider::builder()
            .with_resource(resource)
            .with_reader(
                PeriodicReader::builder(metrics)
                    .with_interval(METRIC_INTERVAL)
                    .build(),
            )
            .build();

        global::set_text_map_propagator(TraceContextPropagator::new());
        global::set_tracer_provider(tracer.clone());
        global::set_meter_provider(meter.clone());
        let _ = EVENTS.set(logger.logger(settings.service_name));
        Ok(Self {
            service_name: settings.service_name,
            tracer,
            meter,
            logger,
        })
    }

    /// A `tracing` layer that exports spans at INFO or above as traces and events at WARN or
    /// above as log records. Events from the exporter's own HTTP stack are excluded so a failing
    /// export cannot feed itself.
    pub fn layer<S>(&self) -> impl Layer<S>
    where
        S: Subscriber + for<'span> LookupSpan<'span>,
    {
        let traces = tracing_opentelemetry::layer()
            .with_tracer(self.tracer.tracer(self.service_name))
            .with_location(false)
            .with_filter(own_events(Level::INFO));
        let logs =
            OpenTelemetryTracingBridge::new(&self.logger).with_filter(own_events(Level::WARN));
        traces.and_then(logs)
    }

    /// Flushes queued telemetry and stops the exporters, waiting at most [`SHUTDOWN_LIMIT`]
    /// for an unreachable collector. The three signals flush in parallel.
    pub fn shutdown(&self) {
        let (done, finished) = std::sync::mpsc::channel::<()>();
        let tracer = self.tracer.clone();
        let logger = self.logger.clone();
        let meter = self.meter.clone();
        let flushes: [Box<dyn FnOnce() + Send>; 3] = [
            Box::new(move || drop(tracer.shutdown())),
            Box::new(move || drop(logger.shutdown())),
            Box::new(move || drop(meter.shutdown())),
        ];
        let mut started = 0;
        for flush in flushes {
            let done = done.clone();
            if std::thread::Builder::new()
                .name("stoa-telemetry-shutdown".into())
                .spawn(move || {
                    flush();
                    let _ = done.send(());
                })
                .is_ok()
            {
                started += 1;
            }
        }
        let deadline = std::time::Instant::now() + SHUTDOWN_LIMIT;
        for _ in 0..started {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            if finished.recv_timeout(left).is_err() {
                break;
            }
        }
    }
}

static EVENTS: OnceLock<SdkLogger> = OnceLock::new();

/// A named operational event, exported as an OTel log record whose `EventName` is `name`.
///
/// Events carry durations, counters and enumerated attributes only: never prompts, Agent output,
/// Terminal bytes, paths or error messages. Before [`Telemetry::start`] (and in tests) they are
/// discarded.
#[must_use = "call emit() to record the event"]
pub struct Event {
    name: &'static str,
    severity: Severity,
    trace: Option<u128>,
    attributes: Vec<(Key, AnyValue)>,
}

/// Starts an informational event.
pub fn event(name: &'static str) -> Event {
    Event {
        name,
        severity: Severity::Info,
        trace: None,
        attributes: Vec::new(),
    }
}

impl Event {
    /// Marks a failure that lost work or left something stuck.
    pub fn error(mut self) -> Self {
        self.severity = Severity::Error;
        self
    }

    /// Records `duration_ms`.
    pub fn duration(self, elapsed: Duration) -> Self {
        self.value("duration_ms", elapsed.as_secs_f64() * 1_000.0)
    }

    /// Adds a numeric attribute. Non-finite values are skipped.
    pub fn value(mut self, key: &'static str, value: f64) -> Self {
        if value.is_finite() {
            self.attributes
                .push((Key::from_static_str(key), AnyValue::Double(value)));
        }
        self
    }

    /// Adds an enumerated or identifier attribute.
    pub fn attr(mut self, key: &'static str, value: impl Into<String>) -> Self {
        self.attributes.push((
            Key::from_static_str(key),
            AnyValue::String(value.into().into()),
        ));
        self
    }

    /// Links the event to a cross-process operation: the 128-bit identifier (such as an Agent
    /// attachment UUID) becomes the record's trace ID, so every process's events for that
    /// operation share one `TraceId`.
    pub fn trace(mut self, id: u128) -> Self {
        self.trace = Some(id);
        self
    }

    pub fn emit(self) {
        #[cfg(feature = "testing")]
        testing::record(&self);
        let Some(logger) = EVENTS.get() else { return };
        let mut record = logger.create_log_record();
        record.set_event_name(self.name);
        record.set_timestamp(SystemTime::now());
        record.set_severity_number(self.severity);
        record.set_severity_text(if self.severity == Severity::Error {
            "ERROR"
        } else {
            "INFO"
        });
        record.add_attributes(self.attributes);
        if let Some(id) = self.trace {
            record.set_trace_context(
                TraceId::from_bytes(id.to_be_bytes()),
                SpanId::INVALID,
                Some(TraceFlags::SAMPLED),
            );
        }
        logger.emit(record);
    }
}

/// Accepts events at `level` or more severe, except those of the export path itself. A static
/// target filter, so disabled callsites are skipped without evaluating each event.
fn own_events(level: Level) -> Targets {
    EXPORT_TARGETS
        .iter()
        .fold(Targets::new().with_default(level), |targets, target| {
            targets.with_target(*target, LevelFilter::OFF)
        })
}

/// Crates on the export path. A target matches its crate and modules (`hyper` covers `hyper::proto`
/// but not `hyper_util`), so each crate is listed.
const EXPORT_TARGETS: &[&str] = &[
    LOCAL_ONLY_TARGET,
    "opentelemetry",
    "opentelemetry_sdk",
    "opentelemetry_otlp",
    "opentelemetry_http",
    "opentelemetry_appender_tracing",
    "tracing_opentelemetry",
    "reqwest",
    "hyper",
    "hyper_util",
    "h2",
    "rustls",
    "tower",
    "tower_http",
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn export_stack_events_are_not_exported() {
        let filter = own_events(Level::WARN);
        assert!(filter.would_enable("stoa_daemon::relay", &Level::WARN));
        assert!(filter.would_enable("stoa_daemon::relay", &Level::ERROR));
        assert!(!filter.would_enable("stoa_daemon::relay", &Level::INFO));
        assert!(!filter.would_enable("opentelemetry_sdk::logs", &Level::ERROR));
        assert!(!filter.would_enable("hyper_util::client", &Level::WARN));
        assert!(!filter.would_enable("hyper::proto::h1", &Level::ERROR));
        assert!(!filter.would_enable("stoa_local::provider", &Level::WARN));
        assert!(!filter.would_enable("stoa_local::process", &Level::WARN));
    }

    #[tokio::test]
    async fn an_agent_host_can_start_telemetry_inside_tokio() {
        let telemetry = Telemetry::start(Settings {
            service_name: "stoa-agent-host",
            service_version: "0.0.1".into(),
            commit: None,
            environment: Settings::build_environment(),
            endpoint: "http://127.0.0.1:1".into(),
            headers: HashMap::new(),
            attributes: Vec::new(),
        })
        .unwrap();
        telemetry.shutdown();
    }

    #[test]
    fn events_before_start_are_discarded() {
        event("test.event")
            .duration(Duration::from_millis(5))
            .attr("kind", "x")
            .emit();
    }
}
