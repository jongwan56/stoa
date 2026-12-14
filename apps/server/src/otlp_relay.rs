//! Relays OTLP/HTTP exports from the Web and from Daemons to the OpenTelemetry collector, so
//! clients need no collector credential of their own. An exporter marks its format before the
//! relay reads the body. Marked bodies pass through without being decoded, inspected or logged.
//!
//! - `POST /api/otlp/v1/{signal}`: a registered device's page, same-origin.
//! - `POST /api/daemons/{daemon_id}/otlp/v1/{signal}`: a Daemon with its bearer credential.
//!
//! The answers follow OTLP/HTTP so exporters retry or give up correctly: the collector's own
//! success, 400 for what the collector refused, 413 for an oversized body and 503, which
//! exporters retry, when the relay is busy or the collector is unreachable or failing. Without a
//! configured collector every export is accepted and discarded.
use std::time::Duration;

use axum::{
    body::{Body, to_bytes},
    extract::{Path, Request, State},
    http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use stoa_domain::DaemonId;
use tokio::sync::Semaphore;

use crate::{
    AppState,
    access::require_access,
    auth::{authenticate_daemon, require_same_origin},
    config::OtlpCollector,
    error::AppResult,
};

/// Largest export body accepted, as sent (compressed when the client compresses).
pub const MAX_BODY_BYTES: usize = 2 * 1024 * 1024;
/// Exports forwarded at once; more are answered 503 for the exporter to retry later.
const MAX_IN_FLIGHT: usize = 8;
/// Bodies being received at once. Bounds memory to this many times [`MAX_BODY_BYTES`].
const MAX_RECEIVING: usize = 32;
/// A client that stops sending mid-body (a phone losing its network) is cut off after this, so it
/// cannot hold a slot until TCP gives up.
const BODY_TIMEOUT: Duration = if cfg!(test) {
    Duration::from_millis(200)
} else {
    Duration::from_secs(10)
};
const UPSTREAM_TIMEOUT: Duration = Duration::from_secs(10);

pub(crate) const TELEMETRY_HEADER: HeaderName = HeaderName::from_static("x-stoa-telemetry");

/// Whether the request carries exactly one `X-Stoa-Telemetry: 1`, the format marker every
/// exporter sends.
fn marked(headers: &HeaderMap) -> bool {
    let mut markers = headers.get_all(TELEMETRY_HEADER).iter();
    markers.next().is_some_and(|value| value == "1") && markers.next().is_none()
}

pub struct OtlpRelay {
    upstream: Option<Upstream>,
    in_flight: Semaphore,
    receiving: Semaphore,
}

struct Upstream {
    client: reqwest::Client,
    endpoint: String,
    authorization: Option<HeaderValue>,
}

impl OtlpRelay {
    pub fn new(collector: Option<&OtlpCollector>) -> Self {
        let upstream = collector.and_then(|collector| {
            let client = reqwest::Client::builder()
                .timeout(UPSTREAM_TIMEOUT)
                .connect_timeout(Duration::from_secs(5))
                .build()
                .inspect_err(|error| tracing::error!(%error, "OTLP relay client unavailable"))
                .ok()?;
            Some(Upstream {
                client,
                endpoint: collector.endpoint.trim_end_matches('/').to_owned(),
                authorization: collector.authorization.as_deref().and_then(|value| {
                    let mut value = HeaderValue::from_str(value).ok()?;
                    value.set_sensitive(true);
                    Some(value)
                }),
            })
        });
        Self {
            upstream,
            in_flight: Semaphore::new(MAX_IN_FLIGHT),
            receiving: Semaphore::new(MAX_RECEIVING),
        }
    }
}

/// The OTLP signal a path names.
fn signal(name: &str) -> Option<&'static str> {
    match name {
        "traces" => Some("traces"),
        "logs" => Some("logs"),
        "metrics" => Some("metrics"),
        _ => None,
    }
}

/// `POST /api/otlp/v1/{signal}` from a registered device's page.
pub async fn web(
    State(state): State<AppState>,
    Path(signal_name): Path<String>,
    request: Request,
) -> AppResult<Response> {
    require_same_origin(request.headers(), &state.config.allowed_origin)?;
    require_access(&state, request.headers()).await?;
    if !marked(request.headers()) {
        return Ok(StatusCode::BAD_REQUEST.into_response());
    }
    Ok(relay(&state, &signal_name, request).await)
}

/// `POST /api/daemons/{daemon_id}/otlp/v1/{signal}` from a Daemon or its Agent Host.
pub async fn daemon(
    State(state): State<AppState>,
    Path((daemon_id, signal_name)): Path<(DaemonId, String)>,
    request: Request,
) -> AppResult<Response> {
    authenticate_daemon(&state, daemon_id, request.headers()).await?;
    if !marked(request.headers()) {
        return Ok(StatusCode::BAD_REQUEST.into_response());
    }
    Ok(relay(&state, &signal_name, request).await)
}

async fn relay(state: &AppState, signal_name: &str, request: Request) -> Response {
    let Some(signal) = signal(signal_name) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let declared = request
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok());
    if declared.is_some_and(|length| length > MAX_BODY_BYTES as u64) {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    }
    if !accepted_encoding(request.headers()) || !accepted_type(request.headers()) {
        return StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response();
    }
    let relay = &state.otlp_relay;
    let Ok(receiving) = relay.receiving.try_acquire() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let (parts, body) = request.into_parts();
    let body = match tokio::time::timeout(BODY_TIMEOUT, to_bytes(body, MAX_BODY_BYTES)).await {
        Err(_) => return StatusCode::REQUEST_TIMEOUT.into_response(),
        Ok(Ok(body)) => body,
        Ok(Err(error)) => {
            let too_large = std::error::Error::source(&error)
                .is_some_and(|source| source.is::<http_body_util::LengthLimitError>());
            return if too_large {
                StatusCode::PAYLOAD_TOO_LARGE
            } else {
                StatusCode::BAD_REQUEST
            }
            .into_response();
        }
    };
    drop(receiving);
    let Some(upstream) = &relay.upstream else {
        return StatusCode::NO_CONTENT.into_response();
    };
    let Ok(_forwarding) = relay.in_flight.try_acquire() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    forward(upstream, signal, &parts.headers, body).await
}

/// Uncompressed or gzip, the encodings OTLP/HTTP exporters use. Anything else is refused rather
/// than passed to the collector to decode.
fn accepted_encoding(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONTENT_ENCODING)
        .is_none_or(|value| matches!(value.as_bytes(), b"gzip" | b"identity"))
}

/// OTLP's protobuf and JSON encodings, with optional parameters such as `charset`.
fn accepted_type(headers: &HeaderMap) -> bool {
    headers.get(header::CONTENT_TYPE).is_none_or(|value| {
        let media = value
            .to_str()
            .unwrap_or_default()
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        media == "application/x-protobuf" || media == "application/json"
    })
}

async fn forward(
    upstream: &Upstream,
    signal: &'static str,
    headers: &HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let mut request = upstream
        .client
        .post(format!("{}/v1/{signal}", upstream.endpoint))
        .header(
            header::CONTENT_TYPE,
            headers
                .get(header::CONTENT_TYPE)
                .cloned()
                .unwrap_or_else(|| HeaderValue::from_static("application/x-protobuf")),
        )
        .body(body);
    if let Some(encoding) = headers.get(header::CONTENT_ENCODING) {
        request = request.header(header::CONTENT_ENCODING, encoding.clone());
    }
    if let Some(authorization) = &upstream.authorization {
        request = request.header(header::AUTHORIZATION, authorization.clone());
    }
    let response = match request.send().await {
        Ok(response) => response,
        Err(error) => {
            tracing::warn!(
                signal,
                timeout = error.is_timeout(),
                connect = error.is_connect(),
                "OTLP collector unreachable"
            );
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        }
    };
    let status = response.status();
    if status.is_success() {
        let content_type = response.headers().get(header::CONTENT_TYPE).cloned();
        let Ok(body) = response.bytes().await else {
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        };
        let mut answer = (status, Body::from(body)).into_response();
        if let Some(content_type) = content_type {
            answer
                .headers_mut()
                .insert(header::CONTENT_TYPE, content_type);
        }
        return answer;
    }
    tracing::warn!(
        signal,
        status = status.as_u16(),
        "OTLP collector refused an export"
    );
    // A collector that is overloaded or failing may accept the same export later; one that
    // rejected it will not.
    if status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error() {
        StatusCode::SERVICE_UNAVAILABLE
    } else {
        StatusCode::BAD_REQUEST
    }
    .into_response()
}
