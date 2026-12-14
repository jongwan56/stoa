//! `http.server.request.duration` for every request, and a log line for every 5xx.
use std::{sync::LazyLock, time::Instant};

use axum::{
    extract::{MatchedPath, Request},
    middleware::Next,
    response::Response,
};
use http::{Method, StatusCode};
use opentelemetry::{KeyValue, global, metrics::Histogram};

/// OpenTelemetry's recommended boundaries for HTTP durations, in seconds.
const BOUNDARIES: [f64; 14] = [
    0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1.0, 2.5, 5.0, 7.5, 10.0,
];

/// Created on first use, which is after `main` installed the meter provider; without one it
/// records nothing.
static DURATION: LazyLock<Histogram<f64>> = LazyLock::new(|| {
    global::meter("stoa-server")
        .f64_histogram("http.server.request.duration")
        .with_unit("s")
        .with_description("Duration of HTTP server requests until the response head")
        .with_boundaries(BOUNDARIES.to_vec())
        .build()
});

/// Records duration by HTTP method and status. A WebSocket or streamed response counts until
/// its head is ready. The matched route template is used in local failure diagnostics.
pub async fn record(request: Request, next: Next) -> Response {
    let started = Instant::now();
    let route = request
        .extensions()
        .get::<MatchedPath>()
        .map_or_else(|| "unmatched".to_owned(), |path| path.as_str().to_owned());
    let method = known_method(request.method());
    let response = next.run(request).await;
    let status = response.status();
    // The OTLP relay answers 503 on purpose when busy or when the collector is down, for exporters
    // to retry; the relay logs the cause itself.
    let deliberate = status == StatusCode::SERVICE_UNAVAILABLE && route.contains("/otlp/");
    if status.is_server_error() && !deliberate {
        let kind = response
            .extensions()
            .get::<crate::error::DatabaseFailureDetails>()
            .map(|details| details.kind);
        tracing::error!(name: "server.request_error", {
            http.route = %route,
            http.request.method = %method,
            http.response.status_code = status.as_u16(),
            kind,
        },
            "request answered with a server error"
        );
    }
    DURATION.record(
        started.elapsed().as_secs_f64(),
        &[
            KeyValue::new("http.request.method", method),
            KeyValue::new("http.response.status_code", i64::from(status.as_u16())),
        ],
    );
    response
}

/// The method, or `_OTHER` for an extension method, as OpenTelemetry's HTTP conventions bound it.
fn known_method(method: &Method) -> &'static str {
    match *method {
        Method::GET => "GET",
        Method::POST => "POST",
        Method::PUT => "PUT",
        Method::DELETE => "DELETE",
        Method::PATCH => "PATCH",
        Method::HEAD => "HEAD",
        Method::OPTIONS => "OPTIONS",
        Method::CONNECT => "CONNECT",
        Method::TRACE => "TRACE",
        _ => "_OTHER",
    }
}
