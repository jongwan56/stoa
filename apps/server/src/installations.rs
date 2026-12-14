use axum::{
    Json,
    extract::{Path, State},
    http::HeaderMap,
};
use chacha20poly1305::{
    XChaCha20Poly1305, XNonce,
    aead::{Aead, KeyInit},
};
use rand::RngExt;
use stoa_protocol::{
    ClientInstallationReceipt, ClientInstallationRequest, ClientInstallationStatus,
};
use uuid::Uuid;

use crate::{AppError, AppResult, AppState, auth, crypto::token_hash};

pub async fn register(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<ClientInstallationRequest>,
) -> AppResult<Json<ClientInstallationReceipt>> {
    auth::require_origin(&headers, &state.config.allowed_origin)?;
    let access = crate::access::require_device(&state, &headers).await?;
    if request.platform != "android" || request.push_provider != "fcm" {
        return Err(AppError::invalid("unsupported client installation"));
    }
    if request.shell_version.is_empty() || request.shell_version.len() > 64 {
        return Err(AppError::invalid("invalid shell version"));
    }
    if !(32..=4096).contains(&request.token.len()) {
        return Err(AppError::invalid("invalid push token"));
    }
    let key = state
        .config
        .push_token_key
        .ok_or_else(|| AppError::configuration("push token encryption is not configured"))?;
    if state.push_notifications.is_none() {
        return Err(AppError::configuration("FCM delivery is not configured"));
    }
    let mut nonce = [0_u8; 24];
    rand::rng().fill(&mut nonce);
    let nonce_value = XNonce::from(nonce);
    let ciphertext = XChaCha20Poly1305::new((&key).into())
        .encrypt(&nonce_value, request.token.as_bytes())
        .map_err(|_| AppError::internal("push token encryption failed"))?;
    let mut transaction = state.pool.begin().await?;
    sqlx::query(
        "INSERT INTO client_installations(
            id, platform, shell_version, push_provider, token_hash, token_nonce, token_ciphertext,
            device_id, language
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
            device_id = excluded.device_id,
            language = excluded.language,
            platform = excluded.platform,
            shell_version = excluded.shell_version,
            push_provider = excluded.push_provider,
            token_hash = excluded.token_hash,
            token_nonce = excluded.token_nonce,
            token_ciphertext = excluded.token_ciphertext,
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
            last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
            revoked_at = NULL",
    )
    .bind(request.installation_id.to_string())
    .bind(request.platform)
    .bind(request.shell_version)
    .bind(request.push_provider)
    .bind(token_hash(&request.token))
    .bind(nonce.to_vec())
    .bind(ciphertext)
    .bind(access.device.id.to_string())
    // The app registers again on every start, so a changed language follows.
    .bind(stoa_text::current().tag())
    .execute(&mut *transaction)
    .await?;
    // Token refresh must retain pending jobs; delivery reads the installation's current token.
    transaction.commit().await?;
    Ok(Json(ClientInstallationReceipt {
        installation_id: request.installation_id,
        status: ClientInstallationStatus::Registered,
    }))
}

pub async fn revoke(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(installation_id): Path<Uuid>,
) -> AppResult<Json<ClientInstallationReceipt>> {
    auth::require_origin(&headers, &state.config.allowed_origin)?;
    crate::access::require_device(&state, &headers).await?;
    let mut transaction = state.pool.begin().await?;
    revoke_on(&mut transaction, &installation_id.to_string(), None).await?;
    transaction.commit().await?;
    Ok(Json(ClientInstallationReceipt {
        installation_id,
        status: ClientInstallationStatus::Revoked,
    }))
}

/// Revokes the installation, erasing its token, and drops the notifications not yet delivered to
/// it. With `token`, only while that is still the installation's token. Says whether it was
/// revoked.
pub(crate) async fn revoke_on(
    connection: &mut sqlx::SqliteConnection,
    id: &str,
    token: Option<&str>,
) -> Result<bool, sqlx::Error> {
    let token_hash = token.map(token_hash);
    let revoked = sqlx::query(
        "UPDATE client_installations
         SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
             token_ciphertext = X'', token_nonce = zeroblob(24),
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ? AND (? IS NULL OR token_hash = ?)",
    )
    .bind(id)
    .bind(&token_hash)
    .bind(&token_hash)
    .execute(&mut *connection)
    .await?
    .rows_affected()
        > 0;
    if revoked {
        crate::notification_ledger::drop_undelivered(connection, id).await?;
    }
    Ok(revoked)
}

/// `revoke_on` for a stored token that cannot be read, only while these exact stored bytes are
/// still the installation's: registering again, even with the same token, stores new ones.
pub(crate) async fn revoke_unreadable(
    connection: &mut sqlx::SqliteConnection,
    id: &str,
    ciphertext: &[u8],
) -> Result<bool, sqlx::Error> {
    let revoked = sqlx::query(
        "UPDATE client_installations
         SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
             token_ciphertext = X'', token_nonce = zeroblob(24),
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ? AND token_ciphertext = ? AND revoked_at IS NULL",
    )
    .bind(id)
    .bind(ciphertext)
    .execute(&mut *connection)
    .await?
    .rows_affected()
        > 0;
    if revoked {
        crate::notification_ledger::drop_undelivered(connection, id).await?;
    }
    Ok(revoked)
}

#[cfg(test)]
mod tests {
    use axum::http::{HeaderValue, header};

    use super::*;
    use crate::{
        ValidatedConfig,
        tests::harness::{self, ORIGIN},
    };

    #[tokio::test]
    async fn registration_encrypts_rotates_and_revokes_tokens() {
        let pool = harness::database().await;
        let cookie = harness::add_session(&pool, "native-installation-test-session").await;
        let state = AppState::new(
            pool.clone(),
            ValidatedConfig {
                push_token_key: Some([9; 32]),
                fcm_service_account: Some(crate::config::FcmServiceAccount {
                    project_id: "stoa-test".into(),
                    client_email: "push@stoa-test.iam.gserviceaccount.com".into(),
                    private_key: "unused-in-registration-test".into(),
                    token_uri: "https://oauth2.googleapis.com/token".into(),
                }),
                ..harness::config()
            },
        );
        let mut headers = HeaderMap::new();
        headers.insert(header::ORIGIN, HeaderValue::from_static(ORIGIN));
        headers.insert(header::COOKIE, HeaderValue::from_str(&cookie).unwrap());
        let device: String = sqlx::query_scalar("SELECT id FROM access_devices")
            .fetch_one(&pool)
            .await
            .unwrap();
        headers.insert(
            crate::access::EXPECTED_DEVICE_HEADER,
            HeaderValue::from_str(&device).unwrap(),
        );
        let installation_id = Uuid::now_v7();
        let _ = stoa_text::scope(
            stoa_text::Language::En,
            register(
                State(state.clone()),
                headers.clone(),
                Json(ClientInstallationRequest {
                    installation_id,
                    platform: "android".into(),
                    shell_version: "0.2.45".into(),
                    push_provider: "fcm".into(),
                    token: "a".repeat(64),
                }),
            ),
        )
        .await
        .unwrap();
        let (ciphertext, revoked): (Vec<u8>, Option<String>) = sqlx::query_as(
            "SELECT token_ciphertext, revoked_at FROM client_installations WHERE id = ?",
        )
        .bind(installation_id.to_string())
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_ne!(ciphertext, vec![b'a'; 64]);
        assert!(revoked.is_none());
        let language: String =
            sqlx::query_scalar("SELECT language FROM client_installations WHERE id = ?")
                .bind(installation_id.to_string())
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(language, "en");
        let (_, pane) = harness::add_agent_pane(&pool).await;
        sqlx::query("INSERT INTO agent_completion_events(pane_id,event_key) VALUES(?,'turn')")
            .bind(pane.to_string())
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO agent_completion_deliveries(pane_id,event_key,installation_id,attempts) VALUES(?,'turn',?,3)")
            .bind(pane.to_string()).bind(installation_id.to_string()).execute(&pool).await.unwrap();
        // Registering again in another language moves the installation's Push to it.
        let _ = stoa_text::scope(
            stoa_text::Language::Ko,
            register(
                State(state.clone()),
                headers.clone(),
                Json(ClientInstallationRequest {
                    installation_id,
                    platform: "android".into(),
                    shell_version: "0.2.45".into(),
                    push_provider: "fcm".into(),
                    token: "b".repeat(64),
                }),
            ),
        )
        .await
        .unwrap();
        let language: String =
            sqlx::query_scalar("SELECT language FROM client_installations WHERE id = ?")
                .bind(installation_id.to_string())
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(language, "ko");
        let attempts: i64 = sqlx::query_scalar(
            "SELECT attempts FROM agent_completion_deliveries WHERE installation_id=?",
        )
        .bind(installation_id.to_string())
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(attempts, 3, "token refresh must preserve a pending retry");
        let hash: String =
            sqlx::query_scalar("SELECT token_hash FROM client_installations WHERE id=?")
                .bind(installation_id.to_string())
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(hash, token_hash(&"b".repeat(64)));
        let _ = revoke(State(state), headers, Path(installation_id))
            .await
            .unwrap();
        let (length, revoked): (i64, Option<String>) = sqlx::query_as(
            "SELECT length(token_ciphertext), revoked_at FROM client_installations WHERE id = ?",
        )
        .bind(installation_id.to_string())
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(length, 0);
        assert!(revoked.is_some());
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM agent_completion_deliveries")
                .fetch_one(&pool)
                .await
                .unwrap(),
            0
        );
    }
}
