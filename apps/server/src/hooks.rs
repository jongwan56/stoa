//! Stateless HTTP webhook ingress that forwards `POST /api/hooks/{daemonId}/{hookId}` to the
//! target Host over its control connection (`jobHooksV1`). The Server keeps no hook secrets or
//! job definitions; the Host verifies and acts on each delivery.
use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    sync::Mutex,
    time::{Duration, Instant},
};

use axum::{
    Json,
    body::{Body, to_bytes},
    extract::{Path, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, header},
    response::{IntoResponse, Response},
};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use serde_json::{Value, json};
use stoa_domain::DaemonId;

use crate::{AppState, hub::JobHookFailure};

pub const MAX_BODY_BYTES: usize = 256 * 1024;
const MAX_HEADERS: usize = 64;
const MAX_HEADER_BYTES: usize = 16 * 1024;
const RATE_LIMIT_MAX: usize = 30;
const RATE_LIMIT_WINDOW: Duration = Duration::from_secs(60);
const RATE_LIMIT_MAX_BUCKETS: usize = 1024;

#[derive(Default)]
pub struct HookRateLimiter {
    buckets: Mutex<HashMap<(DaemonId, String), VecDeque<Instant>>>,
}

impl HookRateLimiter {
    pub fn allow(&self, daemon_id: DaemonId, hook_id: &str) -> bool {
        let now = Instant::now();
        let cutoff = now.checked_sub(RATE_LIMIT_WINDOW).unwrap_or(now);
        let mut buckets = self
            .buckets
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if buckets.len() >= RATE_LIMIT_MAX_BUCKETS {
            buckets.retain(|_, entries| {
                while entries.front().is_some_and(|at| *at < cutoff) {
                    entries.pop_front();
                }
                !entries.is_empty()
            });
        }
        let entries = buckets.entry((daemon_id, hook_id.to_owned())).or_default();
        while entries.front().is_some_and(|at| *at < cutoff) {
            entries.pop_front();
        }
        if entries.len() >= RATE_LIMIT_MAX {
            return false;
        }
        entries.push_back(now);
        true
    }
}

pub async fn deliver(
    State(state): State<AppState>,
    Path((daemon_id, hook_id)): Path<(DaemonId, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if !valid_hook_id(&hook_id) {
        return json_response(StatusCode::NOT_FOUND, None, json!({"error": "not_found"}));
    }
    let exists = sqlx::query_scalar::<_, i64>("SELECT EXISTS(SELECT 1 FROM daemons WHERE id = ?)")
        .bind(daemon_id.to_string())
        .fetch_one(&state.pool)
        .await;
    match exists {
        Ok(1) => {}
        Ok(_) => return json_response(StatusCode::NOT_FOUND, None, json!({"error": "not_found"})),
        Err(error) => {
            tracing::warn!(%error, %daemon_id, "job hook daemon lookup failed");
            return json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                None,
                json!({"error": "internal_error"}),
            );
        }
    }

    let Some(forwarded_headers) = collect_headers(&headers) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            None,
            json!({"error": "headers_too_large"}),
        );
    };

    if !state.hook_rate_limiter.allow(daemon_id, &hook_id) {
        return json_response(
            StatusCode::TOO_MANY_REQUESTS,
            Some("60"),
            json!({"error": "rate_limited"}),
        );
    }

    let Ok(bytes) = to_bytes(body, MAX_BODY_BYTES).await else {
        return json_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            None,
            json!({"error": "payload_too_large"}),
        );
    };

    let base = state.config.public_url.as_str().trim_end_matches('/');
    let url = match uri.query() {
        Some(query) if !query.is_empty() => {
            format!("{base}/api/hooks/{daemon_id}/{hook_id}?{query}")
        }
        _ => format!("{base}/api/hooks/{daemon_id}/{hook_id}"),
    };
    let body_base64 = BASE64.encode(&bytes);

    match state
        .hub
        .deliver_job_hook(
            daemon_id,
            hook_id,
            method.as_str().to_owned(),
            forwarded_headers,
            body_base64,
            url,
        )
        .await
    {
        Ok(delivery) => {
            let status = StatusCode::from_u16(delivery.status)
                .ok()
                .filter(|code| (200..600).contains(&code.as_u16()))
                .unwrap_or(StatusCode::BAD_GATEWAY);
            json_response(status, None, delivery.body)
        }
        Err(JobHookFailure::Unavailable | JobHookFailure::Disconnected) => json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            Some("300"),
            json!({"error": "host_offline"}),
        ),
        Err(JobHookFailure::Busy) => json_response(
            StatusCode::TOO_MANY_REQUESTS,
            Some("10"),
            json!({"error": "host_busy"}),
        ),
        Err(JobHookFailure::TimedOut) => json_response(
            StatusCode::GATEWAY_TIMEOUT,
            None,
            json!({"error": "host_timeout"}),
        ),
    }
}

fn valid_hook_id(hook_id: &str) -> bool {
    !hook_id.is_empty()
        && hook_id.len() <= 128
        && hook_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn skipped_header(name: &str) -> bool {
    matches!(
        name,
        "connection"
            | "cookie"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailers"
            | "transfer-encoding"
            | "upgrade"
    )
}

fn collect_headers(headers: &HeaderMap) -> Option<BTreeMap<String, String>> {
    if headers.len() > MAX_HEADERS {
        return None;
    }
    let mut total_bytes = 0usize;
    let mut map = BTreeMap::<String, String>::new();
    for (name, value) in headers {
        let key = name.as_str().to_ascii_lowercase();
        let val = String::from_utf8_lossy(value.as_bytes());
        total_bytes = total_bytes.saturating_add(key.len() + val.len());
        if total_bytes > MAX_HEADER_BYTES {
            return None;
        }
        if skipped_header(&key) {
            continue;
        }
        map.entry(key)
            .and_modify(|existing| {
                existing.push_str(", ");
                existing.push_str(&val);
            })
            .or_insert_with(|| val.into_owned());
    }
    Some(map)
}

fn json_response(status: StatusCode, retry_after: Option<&'static str>, body: Value) -> Response {
    let mut response = (status, Json(body)).into_response();
    if let Some(seconds) = retry_after {
        response
            .headers_mut()
            .insert(header::RETRY_AFTER, HeaderValue::from_static(seconds));
    }
    response
}
