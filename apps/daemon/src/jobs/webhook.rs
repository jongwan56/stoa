//! Webhook secret generation and request verification for Host jobs.
use std::{collections::BTreeMap, path::Path, time::Duration};

use hmac::{Hmac, KeyInit, Mac};
use rand::Rng;
use sha2::Sha256;
use sqlx::SqlitePool;
use stoa_domain::DaemonId;
use url::Url;
use uuid::Uuid;

use crate::{
    error::DaemonResult,
    jobs::{
        definition::WebhookTrigger,
        gate::{bytes_to_hex, run_shell_command},
        store::{self, HookRow},
    },
};

type HmacSha256 = Hmac<Sha256>;

const VERIFY_TIMEOUT: Duration = Duration::from_secs(5);

pub fn generate_hook_id() -> String {
    let mut bytes = [0u8; 16];
    rand::rng().fill_bytes(&mut bytes);
    bytes_to_hex(&bytes)
}

pub fn generate_secret() -> String {
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    bytes_to_hex(&bytes)
}

pub fn webhook_url(server_url: &Url, daemon_id: DaemonId, hook_id: &str) -> String {
    let base = server_url.as_str().trim_end_matches('/');
    format!("{base}/api/hooks/{daemon_id}/{hook_id}")
}

pub fn auth_mode_label(trigger: &WebhookTrigger) -> String {
    if trigger.verify.is_some() {
        "verify".into()
    } else if trigger.url_only {
        "urlOnly".into()
    } else {
        "secret/hmac".into()
    }
}

pub async fn ensure_hook(
    pool: &SqlitePool,
    job_id: Uuid,
    rotate: bool,
    now_unix: i64,
) -> DaemonResult<HookRow> {
    if !rotate && let Some(existing) = store::load_hook_by_job(pool, job_id).await? {
        return Ok(existing);
    }
    let hook = HookRow {
        hook_id: generate_hook_id(),
        job_id,
        secret: generate_secret(),
        created_at: now_unix,
    };
    store::upsert_hook(pool, &hook).await?;
    Ok(hook)
}

/// Verifies an incoming webhook request according to `trigger`.
pub async fn verify_request(
    trigger: &WebhookTrigger,
    secret: &str,
    method: &str,
    url: &str,
    headers: &BTreeMap<String, String>,
    raw_body: &[u8],
    cwd: &Path,
) -> bool {
    if let Some(verify_cmd) = trigger.verify.as_deref() {
        let mut env = BTreeMap::new();
        env.insert("STOA_HOOK_SECRET".into(), secret.to_owned());
        env.insert("STOA_HOOK_URL".into(), url.to_owned());
        env.insert("STOA_HOOK_METHOD".into(), method.to_owned());
        if let Ok(headers_json) = serde_json::to_string(headers) {
            env.insert("STOA_HOOK_HEADERS".into(), headers_json);
        }
        return matches!(
            run_shell_command(
                verify_cmd,
                cwd,
                VERIFY_TIMEOUT,
                Some(raw_body),
                &env,
                4096,
                2048,
            )
            .await,
            Ok(result) if !result.timed_out && result.exit_code == Some(0)
        );
    }
    if trigger.url_only {
        return true;
    }
    verify_standard_headers(secret, headers, raw_body)
}

fn verify_standard_headers(
    secret: &str,
    headers: &BTreeMap<String, String>,
    raw_body: &[u8],
) -> bool {
    // 1. Authorization: Bearer <secret>
    if let Some(auth) = headers.get("authorization")
        && let Some(token) = auth
            .strip_prefix("Bearer ")
            .or_else(|| auth.strip_prefix("bearer "))
        && constant_time_eq(token.trim().as_bytes(), secret.as_bytes())
    {
        return true;
    }
    // 2. X-Stoa-Secret: <secret>
    if let Some(header_secret) = headers.get("x-stoa-secret")
        && constant_time_eq(header_secret.trim().as_bytes(), secret.as_bytes())
    {
        return true;
    }
    // 3. GitHub X-Hub-Signature-256: sha256=<hex>
    if let Some(sig) = headers.get("x-hub-signature-256")
        && let Some(hex_sig) = sig.trim().strip_prefix("sha256=")
        && verify_hmac_sha256_hex(secret.as_bytes(), raw_body, hex_sig)
    {
        return true;
    }
    // 4. Linear Linear-Signature: <hex>
    if let Some(hex_sig) = headers.get("linear-signature")
        && verify_hmac_sha256_hex(secret.as_bytes(), raw_body, hex_sig.trim())
    {
        return true;
    }
    false
}

pub fn verify_hmac_sha256_hex(key: &[u8], body: &[u8], provided_hex: &str) -> bool {
    let Some(provided) = decode_hex(provided_hex) else {
        return false;
    };
    let Ok(mut mac) = HmacSha256::new_from_slice(key) else {
        return false;
    };
    mac.update(body);
    let expected = mac.finalize().into_bytes();
    constant_time_eq(&expected, &provided)
}

fn decode_hex(hex: &str) -> Option<Vec<u8>> {
    if !hex.len().is_multiple_of(2) {
        return None;
    }
    let mut out = Vec::with_capacity(hex.len() / 2);
    let bytes = hex.as_bytes();
    for pair in bytes.chunks_exact(2) {
        let hi = hex_nibble(pair[0])?;
        let lo = hex_nibble(pair[1])?;
        out.push((hi << 4) | lo);
    }
    Some(out)
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut diff = 0u8;
    for (a, b) in left.iter().zip(right.iter()) {
        diff |= a ^ b;
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn compute_hmac(secret: &str, body: &[u8]) -> String {
        let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(body);
        bytes_to_hex(&mac.finalize().into_bytes())
    }

    #[tokio::test]
    async fn verifies_bearer_secret_github_linear_url_only_and_custom_command() {
        let secret = "super-secret-key";
        let body = br#"{"event":"opened"}"#;
        let cwd = std::env::temp_dir();
        let default_trigger = WebhookTrigger::default();

        // Missing header rejected
        assert!(
            !verify_request(
                &default_trigger,
                secret,
                "POST",
                "https://stoa.example/api/hooks/d/h",
                &BTreeMap::new(),
                body,
                &cwd
            )
            .await
        );

        // Bearer token
        assert!(
            verify_request(
                &default_trigger,
                secret,
                "POST",
                "https://stoa.example/api/hooks/d/h",
                &BTreeMap::from([("authorization".into(), format!("Bearer {secret}"))]),
                body,
                &cwd
            )
            .await
        );

        // X-Stoa-Secret
        assert!(
            verify_request(
                &default_trigger,
                secret,
                "POST",
                "https://stoa.example/api/hooks/d/h",
                &BTreeMap::from([("x-stoa-secret".into(), secret.into())]),
                body,
                &cwd
            )
            .await
        );

        // GitHub HMAC
        let sig = compute_hmac(secret, body);
        assert!(
            verify_request(
                &default_trigger,
                secret,
                "POST",
                "https://stoa.example/api/hooks/d/h",
                &BTreeMap::from([("x-hub-signature-256".into(), format!("sha256={sig}"))]),
                body,
                &cwd
            )
            .await
        );

        // Linear HMAC
        assert!(
            verify_request(
                &default_trigger,
                secret,
                "POST",
                "https://stoa.example/api/hooks/d/h",
                &BTreeMap::from([("linear-signature".into(), sig)]),
                body,
                &cwd
            )
            .await
        );

        // Wrong HMAC rejected
        assert!(
            !verify_request(
                &default_trigger,
                secret,
                "POST",
                "https://stoa.example/api/hooks/d/h",
                &BTreeMap::from([("linear-signature".into(), "00".repeat(32))]),
                body,
                &cwd
            )
            .await
        );

        // urlOnly
        let url_only = WebhookTrigger {
            url_only: true,
            verify: None,
        };
        assert!(
            verify_request(
                &url_only,
                secret,
                "POST",
                "https://stoa.example/api/hooks/d/h",
                &BTreeMap::new(),
                body,
                &cwd
            )
            .await
        );

        // Custom verify command reads stdin & STOA_HOOK_SECRET
        let custom = WebhookTrigger {
            url_only: false,
            verify: Some(
                "test \"$STOA_HOOK_SECRET\" = \"super-secret-key\" && grep -q opened".into(),
            ),
        };
        assert!(
            verify_request(
                &custom,
                secret,
                "POST",
                "https://stoa.example/api/hooks/d/h",
                &BTreeMap::new(),
                body,
                &cwd
            )
            .await
        );
    }
}
