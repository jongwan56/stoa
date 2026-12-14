use std::{sync::Arc, time::Duration};

use chacha20poly1305::{
    XChaCha20Poly1305, XNonce,
    aead::{Aead, KeyInit},
};
use futures_util::{StreamExt, stream};
use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
use serde::{Deserialize, Serialize};
use sqlx::{Row, SqlitePool};
use stoa_domain::PaneId;
use tokio::sync::Mutex;

use crate::{
    AppError, AppResult,
    config::FcmServiceAccount,
    notification_ledger::{self, NotificationKind},
    push_relay_client::RelayClient,
};

const FCM_SCOPE: &str = "https://www.googleapis.com/auth/firebase.messaging";
const DELIVERY_CONCURRENCY: usize = 16;
/// The most deliveries one pass reads: `LIMIT` in `pending_deliveries`.
const DELIVERY_BATCH: usize = 64;

#[derive(Clone)]
pub struct PushNotifications {
    inner: Arc<PushNotificationsInner>,
}

struct PushNotificationsInner {
    client: reqwest::Client,
    sender: Sender,
    /// This Server's public origin, which an app that keeps several Servers opens on a tap.
    origin: String,
    access_token: Mutex<Option<CachedAccessToken>>,
    delivery_lock: Mutex<()>,
}

/// How this Server reaches FCM: with its own service account, or through the app publisher's
/// relay, which holds the account and sends for the Servers it lets in.
enum Sender {
    Fcm(FcmServiceAccount),
    Relay(Arc<RelayClient>),
}

struct CachedAccessToken {
    value: String,
    expires_at: tokio::time::Instant,
}

struct InstallationTarget {
    id: String,
    token: String,
    /// The language a generic notification is written in.
    language: stoa_text::Language,
}

struct PendingDelivery {
    pane_id: PaneId,
    event_key: String,
    /// When the event was recorded, which orders a Pane's notifications on the device.
    created_at: String,
    target: InstallationTarget,
    dismiss: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct CompletionContext {
    pane_id: String,
    tab_id: String,
    workspace_id: String,
    pub(crate) daemon_id: String,
    pub(crate) notice: Option<String>,
    android: std::collections::HashMap<String, stoa_protocol::AndroidNoticeEnvelope>,
}

#[derive(Serialize)]
struct ServiceAccountClaims<'a> {
    iss: &'a str,
    scope: &'static str,
    aud: &'a str,
    iat: u64,
    exp: u64,
}

#[derive(Deserialize)]
struct AccessTokenResponse {
    access_token: String,
    expires_in: u64,
}

impl PushNotifications {
    /// Sends with this Server's own FCM service account.
    pub fn fcm(account: FcmServiceAccount, origin: String) -> Self {
        Self::new(Sender::Fcm(account), origin)
    }

    /// Sends through another Server's Push relay.
    pub fn relay(relay: Arc<RelayClient>, origin: String) -> Self {
        Self::new(Sender::Relay(relay), origin)
    }

    /// The relay this Server sends through, when it has no FCM account.
    pub fn relay_client(&self) -> Option<Arc<RelayClient>> {
        match &self.inner.sender {
            Sender::Relay(relay) => Some(relay.clone()),
            Sender::Fcm(_) => None,
        }
    }

    fn new(sender: Sender, origin: String) -> Self {
        Self {
            inner: Arc::new(PushNotificationsInner {
                client: reqwest::Client::new(),
                sender,
                origin,
                access_token: Mutex::new(None),
                delivery_lock: Mutex::new(()),
            }),
        }
    }

    /// Sends what is due, at most `DELIVERY_BATCH` at a time, and says whether more may be due.
    pub async fn deliver_pending(
        &self,
        pool: &SqlitePool,
        hub: &crate::hub::Hub,
        token_key: [u8; 32],
    ) -> AppResult<bool> {
        let _delivery_guard = self.inner.delivery_lock.lock().await;
        // Without a relay key nothing can go; the due deliveries wait for one, not on a backoff.
        if let Sender::Relay(relay) = &self.inner.sender
            && relay.key().is_none()
        {
            return Ok(false);
        }
        let (deliveries, read, unreadable) = pending_deliveries(pool, token_key).await?;
        // A token this Server cannot read never goes out: the installation is revoked, as for a
        // token FCM refuses, so its jobs leave the batches and the app registers again.
        // Only while that unreadable token is still the installation's: an app that registered
        // again meanwhile keeps its new token, and its jobs go with it in the next pass.
        let mut reregistered = false;
        for (id, ciphertext) in &unreadable {
            let mut transaction = pool.begin().await?;
            let revoked =
                crate::installations::revoke_unreadable(&mut transaction, id, ciphertext).await?;
            transaction.commit().await?;
            if revoked {
                tracing::warn!(installation_id = %id, "Revoked an installation whose Push token cannot be read");
            } else {
                reregistered = true;
            }
        }
        // Counted before unreadable tokens are left out, so a batch they thin is still full.
        let full = read == DELIVERY_BATCH;
        if deliveries.is_empty() {
            return Ok(full || reregistered);
        }
        let access_token = self.access_token().await?;
        let delivered = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        // Jobs this pass sent, revoked or rescheduled; a full batch of them means more may wait.
        let settled = Arc::new(std::sync::atomic::AtomicUsize::new(unreadable.len()));
        // A job the database could not read or record stays due; the pass then counts as failed
        // so the worker comes back to it.
        let faulted = Arc::new(std::sync::atomic::AtomicBool::new(false));
        // A job whose installation took a new token while the old one was refused goes again.
        let refreshed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let sender = self.clone();
        let jobs_pool = pool.clone();
        let hub = hub.clone();
        let delivered_count = Arc::clone(&delivered);
        let settled_count = Arc::clone(&settled);
        let fault = Arc::clone(&faulted);
        let token_refreshed = Arc::clone(&refreshed);
        stream::iter(deliveries)
            .for_each_concurrent(DELIVERY_CONCURRENCY, move |delivery| {
                let sender = sender.clone();
                let pool = jobs_pool.clone();
                let hub = hub.clone();
                let access_token = access_token.clone();
                let delivered_count = Arc::clone(&delivered_count);
                let settled_count = Arc::clone(&settled_count);
                let fault = Arc::clone(&fault);
                let token_refreshed = Arc::clone(&token_refreshed);
                async move {
                    // Android envelopes use the installation's key. Serialize the final target
                    // and payload lookup with membership cleanup before handing the push off.
                    let permit = hub.key_delivery.read(&pool).await;
                    let payload = if delivery.dismiss {
                        dismissal_payload(&delivery)
                    } else {
                        let context = match notification_context(&pool, &hub, delivery.pane_id, &delivery.event_key).await {
                            Ok(Some(context)) => context,
                            Ok(None) => return,
                            Err(error) => {
                                tracing::warn!(%error, pane_id = %delivery.pane_id, "Push completion context could not be loaded");
                                fault.store(true, std::sync::atomic::Ordering::Relaxed);
                                return;
                            }
                        };
                        from_origin(
                            completion_payload(&delivery.target, &context, &delivery.event_key, &delivery.created_at),
                            &sender.inner.origin,
                        )
                    };
                    match sqlx::query_scalar::<_, bool>(
                        "SELECT EXISTS(SELECT 1 FROM notification_push_state
                         WHERE pane_id=? AND event_key=? AND installation_id=? AND (read_at IS NOT NULL)=?)",
                    )
                    .bind(delivery.pane_id.to_string())
                    .bind(&delivery.event_key)
                    .bind(&delivery.target.id)
                    .bind(delivery.dismiss)
                    .fetch_one(&pool)
                    .await
                    {
                        Ok(true) => {}
                        Ok(false) => return,
                        Err(error) => {
                            tracing::warn!(%error, "Push read state unavailable");
                            fault.store(true, std::sync::atomic::Ordering::Relaxed);
                            return;
                        }
                    }
                    let result = tokio::time::timeout(
                        Duration::from_secs(10),
                        sender.send_payload(access_token.as_deref(), &payload),
                    ).await.unwrap_or_else(|_| Err(DeliveryError {
                        message: "Push request timed out".into(),
                        invalid_token: false,
                        waits_for_key: false,
                    }));
                    drop(permit);
                    match result {
                        Ok(()) => {
                            match mark_delivery_complete(
                                &pool,
                                delivery.pane_id,
                                &delivery.event_key,
                                &delivery.target.id,
                                delivery.dismiss,
                            )
                            .await
                            {
                                Ok(()) => {
                                    delivered_count.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                                    settled_count.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                                }
                                Err(error) => {
                                    tracing::warn!(%error, "A sent Push could not be recorded");
                                    fault.store(true, std::sync::atomic::Ordering::Relaxed);
                                }
                            }
                        }
                        Err(error) if error.invalid_token => {
                            match revoke_installation(&pool, &delivery.target.id, &delivery.target.token).await {
                                Ok(true) => {
                                    settled_count.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                                }
                                Ok(false) => token_refreshed.store(true, std::sync::atomic::Ordering::Relaxed),
                                Err(error) => {
                                    tracing::warn!(%error, installation_id = %delivery.target.id, "Invalid Push token could not be revoked");
                                    fault.store(true, std::sync::atomic::Ordering::Relaxed);
                                }
                            }
                        }
                        Err(error) if error.waits_for_key => {
                            tracing::info!(%error, "Push waits for a Push relay key");
                        }
                        Err(error) => {
                            tracing::warn!(
                                error = %error,
                                installation_id = %delivery.target.id,
                                pane_id = %delivery.pane_id,
                                "Agent completion Push delivery failed; retry scheduled"
                            );
                            match mark_delivery_failed(
                                &pool,
                                delivery.pane_id,
                                &delivery.event_key,
                                &delivery.target.id,
                                &error.message,
                                delivery.dismiss,
                            )
                            .await
                            {
                                Ok(()) => {
                                    settled_count.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                                }
                                Err(error) => {
                                    tracing::warn!(%error, "A failed Push could not be rescheduled");
                                    fault.store(true, std::sync::atomic::Ordering::Relaxed);
                                }
                            }
                        }
                    }
                }
            })
            .await;
        let delivered = delivered.load(std::sync::atomic::Ordering::Relaxed);
        if faulted.load(std::sync::atomic::Ordering::Relaxed) {
            return Err(AppError::internal(
                "Push deliveries could not be read or recorded",
            ));
        }
        let more = full && settled.load(std::sync::atomic::Ordering::Relaxed) > 0
            || refreshed.load(std::sync::atomic::Ordering::Relaxed)
            || reregistered;
        // A Push went, so the way to FCM works again: what failed on it goes now, not after
        // its backoff.
        Ok(delivered > 0 && retry_failed_now(pool).await? > 0 || more)
    }

    /// Whether this Server holds the FCM account and so can relay for others.
    pub fn sends_directly(&self) -> bool {
        matches!(self.inner.sender, Sender::Fcm(_))
    }

    /// Sends one message a relayed Server asked for, with this Server's FCM account.
    pub async fn send_relayed(&self, message: serde_json::Value) -> Result<(), RelayError> {
        let access_token = self
            .access_token()
            .await
            .map_err(|error| RelayError::Unavailable(error.to_string()))?;
        if access_token.is_none() {
            return Err(RelayError::Unavailable(
                "this Server has no FCM account".into(),
            ));
        }
        self.send_payload(
            access_token.as_deref(),
            &serde_json::json!({ "message": message }),
        )
        .await
        .map_err(|error| {
            if error.invalid_token {
                RelayError::InvalidToken
            } else {
                RelayError::Unavailable(error.message)
            }
        })
    }

    /// The FCM OAuth token, or `None` when a relay sends instead.
    async fn access_token(&self) -> AppResult<Option<String>> {
        let Sender::Fcm(account) = &self.inner.sender else {
            return Ok(None);
        };
        let mut cached = self.inner.access_token.lock().await;
        if let Some(token) = cached.as_ref()
            && token.expires_at > tokio::time::Instant::now()
        {
            return Ok(Some(token.value.clone()));
        }
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| AppError::internal("system time is before Unix epoch"))?
            .as_secs();
        let claims = ServiceAccountClaims {
            iss: &account.client_email,
            scope: FCM_SCOPE,
            aud: &account.token_uri,
            iat: now,
            exp: now + 3_600,
        };
        let key = EncodingKey::from_rsa_pem(account.private_key.as_bytes())
            .map_err(|error| AppError::configuration(format!("FCM private key: {error}")))?;
        let assertion = encode(&Header::new(Algorithm::RS256), &claims, &key)
            .map_err(|error| AppError::internal(format!("FCM service assertion: {error}")))?;
        let response = self
            .inner
            .client
            .post(&account.token_uri)
            .form(&[
                ("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer"),
                ("assertion", assertion.as_str()),
            ])
            .send()
            .await
            .map_err(|error| AppError::internal(format!("FCM OAuth request: {error}")))?;
        if !response.status().is_success() {
            return Err(AppError::internal(format!(
                "FCM OAuth rejected credentials with status {}",
                response.status()
            )));
        }
        let response: AccessTokenResponse = response
            .json()
            .await
            .map_err(|error| AppError::internal(format!("FCM OAuth response: {error}")))?;
        if response.access_token.trim().is_empty() {
            return Err(AppError::internal(
                "FCM OAuth returned an empty access token",
            ));
        }
        let lifetime = response.expires_in.saturating_sub(60).max(1);
        *cached = Some(CachedAccessToken {
            value: response.access_token.clone(),
            expires_at: tokio::time::Instant::now() + Duration::from_secs(lifetime),
        });
        Ok(Some(response.access_token))
    }

    pub(crate) async fn send_payload(
        &self,
        access_token: Option<&str>,
        payload: &serde_json::Value,
    ) -> Result<(), DeliveryError> {
        let request = match (&self.inner.sender, access_token) {
            (Sender::Fcm(account), Some(access_token)) => self
                .inner
                .client
                .post(format!(
                    "https://fcm.googleapis.com/v1/projects/{}/messages:send",
                    account.project_id
                ))
                .bearer_auth(access_token)
                .json(&payload),
            (Sender::Relay(relay), _) => {
                return self.send_to_relay(relay, payload).await;
            }
            (Sender::Fcm(_), None) => {
                return Err(DeliveryError {
                    message: "FCM access token missing".into(),
                    invalid_token: false,
                    waits_for_key: false,
                });
            }
        };
        let response = request.send().await.map_err(|error| DeliveryError {
            message: error.to_string(),
            invalid_token: false,
            waits_for_key: false,
        })?;
        if response.status().is_success() {
            return Ok(());
        }
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        Err(DeliveryError {
            message: format!("FCM {status}: {}", truncate_log(&body)),
            invalid_token: body.contains("UNREGISTERED"),
            waits_for_key: false,
        })
    }
}

/// `createdAt` lets the device keep a Pane's newest event: FCM may deliver an older one later.
fn completion_payload(
    target: &InstallationTarget,
    context: &CompletionContext,
    event_key: &str,
    created_at: &str,
) -> serde_json::Value {
    let kind = NotificationKind::from_key(event_key);
    let open_url = format!("/open?paneId={}", context.pane_id);
    let id = notification_ledger::notification_id(&context.pane_id, event_key);
    let mut payload = serde_json::json!({
        "message": {
            "token": target.token,
            "data": {
                "type": kind.wire_type(), "notificationId": id, "createdAt": created_at,
                "paneId": context.pane_id, "tabId": context.tab_id, "workspaceId": context.workspace_id, "url": open_url,
                "title": "Stoa", "body": stoa_text::text_in(target.language, "server.notifications.generic", &[])
            },
            "android": { "priority": "high", "ttl": "86400s" }
        }
    });
    let data = payload["message"]["data"]
        .as_object_mut()
        .expect("notification data");
    if let Some(envelope) = context.android.get(&target.id) {
        data.remove("title");
        data.remove("body");
        data.insert("sealedKey".into(), envelope.sealed_key.clone().into());
        data.insert("sealed".into(), envelope.sealed.clone().into());
    }
    payload
}

/// Names the Server that sent a notification, so tapping it opens that Server's Pane.
fn from_origin(mut payload: serde_json::Value, origin: &str) -> serde_json::Value {
    payload["message"]["data"]["origin"] = origin.into();
    payload
}

fn dismissal_payload(delivery: &PendingDelivery) -> serde_json::Value {
    serde_json::json!({"message": {
        "token": delivery.target.token,
        "data": {
            "type": "agentNotificationDismissed",
            "notificationId": notification_ledger::notification_id(&delivery.pane_id.to_string(), &delivery.event_key)
        },
        "android": {"priority": "high", "ttl": "86400s"}
    }})
}

/// Delivers on every completion change, when a relay key arrives, and when the earliest retry
/// falls due.
pub fn spawn_delivery_worker(
    pool: SqlitePool,
    push: PushNotifications,
    token_key: [u8; 32],
    hub: &crate::hub::Hub,
) {
    let mut changes = hub.subscribe_completions();
    let mut keys = push.relay_client().map(|relay| relay.key_changes());
    let hub = hub.clone();
    tokio::spawn(async move {
        // After a pass that could not run (the FCM token or the database failed), the due jobs
        // are tried again on this doubling wait, as a failed send would be.
        let mut failed_wait = None::<Duration>;
        loop {
            let started = match pass_start(&pool).await {
                Ok(started) => started,
                Err(error) => {
                    tracing::warn!(%error, "Pending Push deliveries could not be processed");
                    String::new()
                }
            };
            let retry = match push.deliver_pending(&pool, &hub, token_key).await {
                Ok(true) => continue,
                Ok(false) => {
                    failed_wait = None;
                    // A job falling due while the pass ran is after its start, so it goes next.
                    match next_retry(&pool, &started).await {
                        Ok(retry) => retry,
                        Err(error) => {
                            tracing::warn!(%error, "The next Push retry could not be read");
                            failed_wait = Some(Duration::from_secs(10));
                            failed_wait
                        }
                    }
                }
                Err(error) => {
                    let wait = failed_wait.map_or(Duration::from_secs(10), |wait| {
                        (wait * 2).min(Duration::from_secs(600))
                    });
                    failed_wait = Some(wait);
                    tracing::warn!(%error, retry_in = ?wait, "Pending Push deliveries could not be processed");
                    Some(wait)
                }
            };
            let key_changed = async {
                match keys.as_mut() {
                    Some(keys) => keys.changed().await,
                    None => std::future::pending().await,
                }
            };
            let retry_due = async {
                match retry {
                    Some(after) => tokio::time::sleep(after).await,
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                change = changes.changed() => if change.is_err() { break },
                change = key_changed => if change.is_err() { break },
                () = retry_due => {}
            }
        }
    });
}

#[derive(Debug)]
pub(crate) struct DeliveryError {
    message: String,
    invalid_token: bool,
    /// The relay has no key for this Server now; the delivery is not a failure and goes once
    /// the Server registers again.
    waits_for_key: bool,
}

impl std::fmt::Display for DeliveryError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

/// What a notification of the event says, as every client shows it: its Pane's context, and
/// whether the agent still works in the background.
pub(crate) async fn notification_context(
    pool: &SqlitePool,
    _hub: &crate::hub::Hub,
    pane_id: PaneId,
    event_key: &str,
) -> AppResult<Option<CompletionContext>> {
    completion_context(pool, pane_id, event_key).await
}

pub(crate) async fn completion_context(
    pool: &SqlitePool,
    pane_id: PaneId,
    event_key: &str,
) -> AppResult<Option<CompletionContext>> {
    let row = sqlx::query(
        "SELECT tabs.id AS tab_id, workspaces.id AS workspace_id, workspaces.daemon_id,
                contents.sealed AS notice
         FROM panes JOIN tabs ON tabs.id = panes.tab_id
         JOIN workspaces ON workspaces.id = tabs.workspace_id
         LEFT JOIN agent_notification_contents contents
           ON contents.pane_id = panes.id AND contents.event_key = ? AND contents.recipient = 'host'
         WHERE panes.id = ?",
    )
    .bind(event_key)
    .bind(pane_id.to_string())
    .fetch_optional(pool)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let records: Vec<(String, String)> = sqlx::query_as(
        "SELECT recipient, sealed FROM agent_notification_contents
         WHERE pane_id = ? AND event_key = ? AND recipient != 'host'",
    )
    .bind(pane_id.to_string())
    .bind(event_key)
    .fetch_all(pool)
    .await?;
    let android = records
        .into_iter()
        .filter_map(|(recipient, sealed)| {
            serde_json::from_str(&sealed)
                .ok()
                .map(|record| (recipient, record))
        })
        .collect();
    Ok(Some(CompletionContext {
        pane_id: pane_id.to_string(),
        tab_id: row.try_get("tab_id")?,
        workspace_id: row.try_get("workspace_id")?,
        daemon_id: row.try_get("daemon_id")?,
        notice: row.try_get("notice")?,
        android,
    }))
}

#[cfg(test)]
async fn active_installations(
    pool: &SqlitePool,
    token_key: [u8; 32],
) -> AppResult<Vec<InstallationTarget>> {
    let rows = sqlx::query(
        "SELECT id, language, token_nonce, token_ciphertext
         FROM client_installations
         WHERE revoked_at IS NULL
         ORDER BY created_at, id",
    )
    .fetch_all(pool)
    .await?;
    let cipher = XChaCha20Poly1305::new((&token_key).into());
    let mut targets = Vec::with_capacity(rows.len());
    for row in rows {
        let id: String = row.try_get("id")?;
        let Some(token) = stored_token(&cipher, &id, &row)? else {
            continue;
        };
        let language = installation_language(&row.try_get::<String, _>("language")?)?;
        targets.push(InstallationTarget {
            id,
            token,
            language,
        });
    }
    Ok(targets)
}

/// The language an installation registered in.
fn installation_language(tag: &str) -> AppResult<stoa_text::Language> {
    stoa_text::Language::parse(tag)
        .ok_or_else(|| AppError::internal(format!("stored installation language: {tag}")))
}

/// The Push token in an installation row's `token_nonce` and
/// `token_ciphertext`, or `None` when they cannot be read; that is logged and the installation
/// skipped.
fn stored_token(
    cipher: &XChaCha20Poly1305,
    id: &str,
    row: &sqlx::sqlite::SqliteRow,
) -> AppResult<Option<String>> {
    let nonce: Vec<u8> = row.try_get("token_nonce")?;
    let ciphertext: Vec<u8> = row.try_get("token_ciphertext")?;
    let Ok(nonce) = <[u8; 24]>::try_from(nonce) else {
        tracing::warn!(installation_id = %id, "Stored Push token nonce is invalid");
        return Ok(None);
    };
    let Ok(plaintext) = cipher.decrypt(&XNonce::from(nonce), ciphertext.as_slice()) else {
        tracing::warn!(installation_id = %id, "Stored Push token could not be decrypted");
        return Ok(None);
    };
    let Ok(target) = String::from_utf8(plaintext) else {
        tracing::warn!(installation_id = %id, "Stored Push token is unreadable");
        return Ok(None);
    };
    Ok(Some(target))
}

/// The due jobs with readable tokens, how many rows the batch read, and the installations whose
/// token could not be read, each with the stored bytes it could not read.
async fn pending_deliveries(
    pool: &SqlitePool,
    token_key: [u8; 32],
) -> AppResult<(Vec<PendingDelivery>, usize, Vec<(String, Vec<u8>)>)> {
    let rows = sqlx::query(
        "SELECT delivery.pane_id, delivery.event_key, installation.id, installation.language,
                installation.token_nonce, installation.token_ciphertext,
                event.read_at IS NOT NULL AS dismiss, source.created_at AS event_created_at
         FROM agent_completion_deliveries AS delivery
         JOIN client_installations AS installation ON installation.id = delivery.installation_id
         JOIN notification_push_state AS event USING (pane_id, event_key, installation_id)
         JOIN agent_completion_events AS source USING (pane_id, event_key)
         WHERE installation.revoked_at IS NULL AND delivery.dismissed_at IS NULL AND (
           (delivery.delivered_at IS NULL AND event.read_at IS NULL
            AND delivery.next_attempt_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
           OR (event.read_at IS NOT NULL AND delivery.dismissed_at IS NULL
            AND (delivery.next_dismiss_attempt_at IS NULL
                 OR delivery.next_dismiss_attempt_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))))
         ORDER BY delivery.created_at, delivery.pane_id, delivery.installation_id
         LIMIT 64",
    )
    .fetch_all(pool)
    .await?;
    let cipher = XChaCha20Poly1305::new((&token_key).into());
    let read = rows.len();
    let mut deliveries = Vec::with_capacity(read);
    let mut unreadable = Vec::new();
    for row in rows {
        let id: String = row.try_get("id")?;
        let Some(token) = stored_token(&cipher, &id, &row)? else {
            if !unreadable.iter().any(|(known, _)| *known == id) {
                let ciphertext: Vec<u8> = row.try_get("token_ciphertext")?;
                unreadable.push((id, ciphertext));
            }
            continue;
        };
        let pane_id = row
            .try_get::<String, _>("pane_id")?
            .parse()
            .map_err(|error| AppError::internal(format!("stored Push Pane ID: {error}")))?;
        deliveries.push(PendingDelivery {
            pane_id,
            event_key: row.try_get("event_key")?,
            created_at: row.try_get("event_created_at")?,
            target: InstallationTarget {
                id,
                token,
                language: installation_language(&row.try_get::<String, _>("language")?)?,
            },
            dismiss: row.try_get("dismiss")?,
        });
    }
    Ok((deliveries, read, unreadable))
}

/// The undelivered, undismissed deliveries a pass reads.
macro_rules! open_deliveries {
    () => {
        "FROM agent_completion_deliveries AS delivery
         JOIN client_installations AS installation ON installation.id = delivery.installation_id
         JOIN notification_push_state AS event USING (pane_id, event_key, installation_id)
         WHERE installation.revoked_at IS NULL AND delivery.dismissed_at IS NULL"
    };
}

/// Makes every delivery waiting out a failure's backoff due now.
async fn retry_failed_now(pool: &SqlitePool) -> AppResult<u64> {
    let sent = sqlx::query(
        "UPDATE agent_completion_deliveries
         SET next_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE delivered_at IS NULL AND dismissed_at IS NULL AND attempts > 0
           AND next_attempt_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    )
    .execute(pool)
    .await?
    .rows_affected();
    let dismissed = sqlx::query(
        "UPDATE agent_completion_deliveries
         SET next_dismiss_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE dismissed_at IS NULL AND dismiss_attempts > 0
           AND next_dismiss_attempt_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    )
    .execute(pool)
    .await?
    .rows_affected();
    Ok(sent + dismissed)
}

/// The database's clock when a pass starts, in the form delivery times are stored.
async fn pass_start(pool: &SqlitePool) -> AppResult<String> {
    Ok(
        sqlx::query_scalar("SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now')")
            .fetch_one(pool)
            .await?,
    )
}

/// How long until the earliest failed delivery due after `since` may be tried again, if one waits;
/// zero when it is due already. Jobs due before `since` were the pass's to send.
async fn next_retry(pool: &SqlitePool, since: &str) -> AppResult<Option<Duration>> {
    let seconds: Option<f64> = sqlx::query_scalar(concat!(
        "SELECT (julianday(MIN(retry)) - julianday('now')) * 86400 FROM (
           SELECT delivery.next_attempt_at AS retry ",
        open_deliveries!(),
        " AND delivery.delivered_at IS NULL AND event.read_at IS NULL
             AND delivery.next_attempt_at > ?1
           UNION ALL
           SELECT delivery.next_dismiss_attempt_at ",
        open_deliveries!(),
        " AND event.read_at IS NOT NULL
             AND delivery.next_dismiss_attempt_at > ?1)"
    ))
    .bind(since)
    .fetch_one(pool)
    .await?;
    Ok(seconds.map(|seconds| Duration::from_secs_f64(seconds.max(0.0))))
}

async fn mark_delivery_complete(
    pool: &SqlitePool,
    pane_id: PaneId,
    event_key: &str,
    installation_id: &str,
    dismiss: bool,
) -> AppResult<()> {
    if dismiss {
        sqlx::query("UPDATE agent_completion_deliveries SET dismissed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), dismiss_error = NULL
            WHERE pane_id = ? AND event_key = ? AND installation_id = ?")
            .bind(pane_id.to_string()).bind(event_key).bind(installation_id).execute(pool).await?;
        return Ok(());
    }
    sqlx::query(
        "UPDATE agent_completion_deliveries
         SET delivered_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
             last_error = NULL,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE pane_id = ? AND event_key = ? AND installation_id = ?",
    )
    .bind(pane_id.to_string())
    .bind(event_key)
    .bind(installation_id)
    .execute(pool)
    .await?;
    Ok(())
}

async fn mark_delivery_failed(
    pool: &SqlitePool,
    pane_id: PaneId,
    event_key: &str,
    installation_id: &str,
    error: &str,
    dismiss: bool,
) -> AppResult<()> {
    if dismiss {
        sqlx::query("UPDATE agent_completion_deliveries SET dismiss_attempts = dismiss_attempts + 1,
            next_dismiss_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now',
                CASE WHEN dismiss_attempts < 5 THEN '+' || ((1 << dismiss_attempts) * 10) || ' seconds' ELSE '+10 minutes' END),
            dismiss_error = ? WHERE pane_id = ? AND event_key = ? AND installation_id = ?")
            .bind(truncate_log(error)).bind(pane_id.to_string()).bind(event_key).bind(installation_id).execute(pool).await?;
        return Ok(());
    }
    sqlx::query(
        "UPDATE agent_completion_deliveries
         SET attempts = attempts + 1,
             next_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now',
                 CASE WHEN attempts < 5 THEN '+' || ((1 << attempts) * 10) || ' seconds'
                      ELSE '+10 minutes' END),
             last_error = ?,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE pane_id = ? AND event_key = ? AND installation_id = ?",
    )
    .bind(truncate_log(error))
    .bind(pane_id.to_string())
    .bind(event_key)
    .bind(installation_id)
    .execute(pool)
    .await?;
    Ok(())
}

/// Revokes the installation whose token FCM refused. Says whether it did: a response for an old
/// token must not revoke an installation that refreshed its token meanwhile.
async fn revoke_installation(pool: &SqlitePool, id: &str, rejected_token: &str) -> AppResult<bool> {
    let mut transaction = pool.begin().await?;
    let revoked =
        crate::installations::revoke_on(&mut transaction, id, Some(rejected_token)).await?;
    transaction.commit().await?;
    Ok(revoked)
}

impl PushNotifications {
    /// Asks the relay to send the FCM `message`. It answers 410 for a token FCM no longer knows.
    async fn send_to_relay(
        &self,
        relay: &RelayClient,
        payload: &serde_json::Value,
    ) -> Result<(), DeliveryError> {
        let key = relay.key().ok_or_else(|| DeliveryError {
            message: "not registered with the Push relay yet".into(),
            invalid_token: false,
            waits_for_key: true,
        })?;
        let response = self
            .inner
            .client
            .post(relay.messages_url())
            .bearer_auth(&key)
            .timeout(Duration::from_secs(30))
            .json(&payload["message"])
            .send()
            .await
            .map_err(|error| DeliveryError {
                message: format!("Push relay: {error}"),
                invalid_token: false,
                waits_for_key: false,
            })?;
        let status = response.status();
        if status.is_success() {
            return Ok(());
        }
        if status == reqwest::StatusCode::UNAUTHORIZED {
            relay.key_refused(&key);
        }
        let body = response.text().await.unwrap_or_default();
        Err(DeliveryError {
            message: format!("Push relay {status}: {}", truncate_log(&body)),
            invalid_token: status == reqwest::StatusCode::GONE,
            waits_for_key: status == reqwest::StatusCode::UNAUTHORIZED,
        })
    }
}

/// Why the relay could not send a message for another Server.
#[derive(Debug)]
pub enum RelayError {
    /// FCM no longer knows the token; the asking Server forgets the installation.
    InvalidToken,
    Unavailable(String),
}

/// At most the first 512 bytes of `value`, ending on a character boundary.
pub(crate) fn truncate_log(value: &str) -> &str {
    &value[..value.floor_char_boundary(512)]
}

#[cfg(test)]
mod tests {
    use chacha20poly1305::{XChaCha20Poly1305, XNonce, aead::Aead};

    use super::*;
    use crate::tests::harness::{agent_pane, database};

    #[tokio::test]
    async fn a_server_without_fcm_sends_through_the_relay_with_its_key() {
        use axum::{Router, extract::State as AxumState, http::HeaderMap, routing::post};
        type Seen = std::sync::Arc<std::sync::Mutex<Vec<(String, serde_json::Value)>>>;
        let seen: Seen = Seen::default();
        let relay_app = Router::new()
            .route(
                "/api/push-relay/messages",
                post(
                    |AxumState(seen): AxumState<Seen>,
                     headers: HeaderMap,
                     axum::Json(body): axum::Json<serde_json::Value>| async move {
                        let auth = headers["authorization"].to_str().unwrap().to_owned();
                        let status = match body["token"].as_str() {
                            Some("gone-token") => axum::http::StatusCode::GONE,
                            Some("after-revocation") => axum::http::StatusCode::UNAUTHORIZED,
                            _ => axum::http::StatusCode::NO_CONTENT,
                        };
                        seen.lock().unwrap().push((auth, body));
                        status
                    },
                ),
            )
            .with_state(seen.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let _relay = stoa_transport::AbortTask(tokio::spawn(async move {
            axum::serve(listener, relay_app).await.unwrap()
        }));
        let relay = Arc::new(RelayClient::new(
            format!("http://{address}/").parse().unwrap(),
        ));
        relay.set_key_for_test("team-key");
        let push = PushNotifications::relay(relay.clone(), "https://stoa.team.example".into());
        assert!(!push.sends_directly());
        assert_eq!(push.access_token().await.unwrap(), None);
        let payload =
            serde_json::json!({"message": {"token": "device-token", "data": {"type": "x"}}});
        push.send_payload(None, &payload).await.unwrap();
        let gone = serde_json::json!({"message": {"token": "gone-token", "data": {}}});
        assert!(
            push.send_payload(None, &gone)
                .await
                .unwrap_err()
                .invalid_token
        );
        {
            let seen = seen.lock().unwrap();
            assert_eq!(seen[0].0, "Bearer team-key");
            // The relay gets the FCM message itself, not the request envelope.
            assert_eq!(seen[0].1, payload["message"]);
        }
        // A key the relay no longer accepts is dropped, so this Server registers again.
        let refused = serde_json::json!({"message": {"token": "after-revocation", "data": {}}});
        assert!(push.send_payload(None, &refused).await.is_err());
        assert_eq!(relay.key(), None);
        assert!(
            push.send_payload(None, &payload).await.is_err(),
            "no key, no send"
        );
    }

    #[tokio::test]
    async fn push_relays_only_the_matching_opaque_envelope_and_uses_generic_fallback() {
        let (pool, _, _, pane) = agent_pane().await;
        let installation = uuid::Uuid::now_v7();
        let envelope = stoa_protocol::AndroidNoticeEnvelope {
            installation_id: installation,
            sealed_key: "opaque-wrapped-key".into(),
            sealed: "opaque-ciphertext".into(),
        };
        sqlx::query(
            "INSERT INTO agent_notification_contents
            (pane_id, event_key, recipient, sealed, stream_epoch, runtime_sequence)
            VALUES (?, 'turn', ?, ?, ?, 1)",
        )
        .bind(pane.to_string())
        .bind(installation.to_string())
        .bind(serde_json::to_string(&envelope).unwrap())
        .bind(uuid::Uuid::now_v7().to_string())
        .execute(&pool)
        .await
        .unwrap();
        let context = completion_context(&pool, pane, "turn")
            .await
            .unwrap()
            .unwrap();
        let mut target = InstallationTarget {
            id: installation.to_string(),
            token: "x".repeat(256),
            language: stoa_text::Language::Ko,
        };
        let sealed = completion_payload(&target, &context, "turn", "2026-12-08T01:00:00.000Z");
        let data = &sealed["message"]["data"];
        assert_eq!(data["createdAt"], "2026-12-08T01:00:00.000Z");
        assert_eq!(data["sealed"], envelope.sealed);
        assert_eq!(data["sealedKey"], envelope.sealed_key);
        assert!(data.get("title").is_none() && data.get("body").is_none());
        assert_eq!(data["paneId"], pane.to_string());
        assert_eq!(data["url"], format!("/open?paneId={pane}"));
        let sent = from_origin(sealed, "https://stoa.team.example");
        assert_eq!(
            sent["message"]["data"]["origin"],
            "https://stoa.team.example"
        );
        target.id = uuid::Uuid::now_v7().to_string();
        // Each installation reads the generic notice in its own language, whatever the
        // language of the work that triggered it.
        let generic = stoa_text::sync_scope(stoa_text::Language::En, || {
            completion_payload(
                &target,
                &context,
                "question:turn",
                "2026-12-08T01:00:00.000Z",
            )
        });
        let data = &generic["message"]["data"];
        assert_eq!(data["title"], "Stoa");
        assert_eq!(data["body"], "새 알림이 있습니다");
        target.language = stoa_text::Language::En;
        let english = completion_payload(&target, &context, "turn", "2026-12-08T01:00:00.000Z");
        assert_eq!(
            english["message"]["data"]["body"],
            "You have a new notification"
        );
        assert_eq!(data["type"], "agentQuestion");
        assert!(data.get("sealed").is_none());
        assert!(generic["message"].get("notification").is_none());
    }

    /// An unread attention event `turn` on `pane` for a remembered device, with a Push job for its
    /// Android installation `installation`, whose token is `ciphertext` under `nonce`.
    async fn unread_push(
        pool: &SqlitePool,
        pane: PaneId,
        installation: &str,
        nonce: &[u8],
        ciphertext: &[u8],
    ) {
        crate::tests::harness::add_session(pool, "device").await;
        sqlx::query(
            "INSERT INTO client_installations(id,platform,shell_version,push_provider,token_hash,
                token_nonce,token_ciphertext,device_id,language)
             VALUES(?,'android','0.2.45','fcm','hash',?,?,(SELECT id FROM access_devices),'ko')",
        )
        .bind(installation)
        .bind(nonce)
        .bind(ciphertext)
        .execute(pool)
        .await
        .unwrap();
        for statement in [
            "INSERT INTO agent_completion_events(pane_id,event_key) VALUES(?1,'turn')",
            "INSERT INTO notification_receipts(pane_id,event_key,bundle_id)
             SELECT ?1,'turn',bundle_id FROM access_devices",
            "INSERT INTO agent_completion_deliveries(pane_id,event_key,installation_id)
             VALUES(?1,'turn',?2)",
        ] {
            sqlx::query(statement)
                .bind(pane.to_string())
                .bind(installation)
                .execute(pool)
                .await
                .unwrap();
        }
    }

    #[tokio::test]
    async fn pending_push_jobs_exclude_read_completions_on_every_installation() {
        let (pool, hub, _, pane) = agent_pane().await;
        let key = [5; 32];
        let cipher = XChaCha20Poly1305::new((&key).into());
        let nonce = [1; 24];
        let ciphertext = cipher
            .encrypt(&XNonce::from(nonce), b"token".as_slice())
            .unwrap();
        crate::tests::harness::add_session(&pool, "device").await;
        for id in ["one", "two"] {
            sqlx::query("INSERT INTO client_installations(id,platform,shell_version,push_provider,token_hash,token_nonce,token_ciphertext,device_id,language) VALUES(?,'android','0.2.45','fcm',?,?,?,(SELECT id FROM access_devices),'en')")
                .bind(id).bind(id).bind(nonce.to_vec()).bind(&ciphertext).execute(&pool).await.unwrap();
        }
        let sequence = std::sync::atomic::AtomicU64::new(0);
        let send = |mut value: serde_json::Value| {
            value["paneId"] = serde_json::json!(pane);
            value["streamEpoch"] = serde_json::json!(uuid::Uuid::nil());
            value["runtimeSequence"] =
                serde_json::json!(sequence.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1);
            value.to_string()
        };
        let finished = |turn: &str| {
            send(
                serde_json::json!({"type":"attention","reason":"finished","turnId":turn,"timestamp":turn}),
            )
        };
        hub.route_agent_from_daemon(finished("read")).await;
        assert_eq!(pending_deliveries(&pool, key).await.unwrap().0.len(), 2);
        // The user saw the first turn before the next one finished.
        hub.route_agent_from_daemon(send(serde_json::json!({"type":"attentionCleared"})))
            .await;
        let bundle: String = sqlx::query_scalar("SELECT bundle_id FROM access_devices")
            .fetch_one(&pool)
            .await
            .unwrap();
        notification_ledger::acknowledge(
            &mut pool.acquire().await.unwrap(),
            pane,
            bundle.parse().unwrap(),
            i64::MAX,
        )
        .await
        .unwrap();
        hub.route_agent_from_daemon(finished("unread")).await;
        let jobs = pending_deliveries(&pool, key).await.unwrap().0;
        assert_eq!(jobs.len(), 4);
        assert_eq!(
            jobs.iter()
                .filter(|job| job.dismiss && job.event_key == "read")
                .count(),
            2
        );
        assert_eq!(
            jobs.iter()
                .filter(|job| !job.dismiss && job.event_key == "unread")
                .count(),
            2
        );
        for job in jobs.iter().filter(|job| job.dismiss) {
            mark_delivery_complete(&pool, pane, &job.event_key, &job.target.id, true)
                .await
                .unwrap();
        }
        hub.route_agent_from_daemon(send(
            serde_json::json!({"type":"turnState","turnId":"active","state":"running"}),
        ))
        .await;
        let question = serde_json::json!({"type":"attention","reason":"permission","turnId":"active",
            "requestId":"ask","timestamp":"ask"});
        assert!(
            hub.route_agent_from_daemon(send(question.clone()))
                .await
                .question_created
        );
        assert!(
            !hub.route_agent_from_daemon(send(question))
                .await
                .question_created
        );
        let jobs = pending_deliveries(&pool, key).await.unwrap().0;
        assert_eq!(
            jobs.iter()
                .filter(
                    |job| NotificationKind::from_key(&job.event_key) == NotificationKind::Question
                )
                .count(),
            2
        );
        // Answering the request closes its notification.
        hub.route_agent_from_daemon(send(
            serde_json::json!({"type":"attentionResolved","requestId":"ask"}),
        ))
        .await;
        let jobs = pending_deliveries(&pool, key).await.unwrap().0;
        assert_eq!(jobs.len(), 4);
        assert_eq!(jobs.iter().filter(|job| job.dismiss).count(), 2);
    }

    /// Without a relay key a due Push is not a failure: it waits for the key and goes as soon
    /// as the Server registers again.
    #[tokio::test]
    async fn a_push_without_a_relay_key_goes_when_the_key_arrives() {
        use axum::{Router, routing::post};
        let (pool, _, _, pane) = agent_pane().await;
        let key = [5; 32];
        let nonce = [1; 24];
        let token = XChaCha20Poly1305::new((&key).into())
            .encrypt(&XNonce::from(nonce), b"token".as_slice())
            .unwrap();
        unread_push(&pool, pane, "one", &nonce, &token).await;
        let (sent, mut sends) = tokio::sync::mpsc::unbounded_channel::<()>();
        let relay_app = Router::new().route(
            "/api/push-relay/messages",
            post(move || {
                let sent = sent.clone();
                async move {
                    sent.send(()).unwrap();
                    axum::http::StatusCode::NO_CONTENT
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let _relay = stoa_transport::AbortTask(tokio::spawn(async move {
            axum::serve(listener, relay_app).await.unwrap()
        }));
        let relay = Arc::new(RelayClient::new(
            format!("http://{address}/").parse().unwrap(),
        ));
        let hub = crate::hub::Hub::new(pool.clone());
        spawn_delivery_worker(
            pool.clone(),
            PushNotifications::relay(relay.clone(), "https://stoa.team.example".into()),
            key,
            &hub,
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
        let attempts: i64 = sqlx::query_scalar("SELECT attempts FROM agent_completion_deliveries")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(attempts, 0);
        relay.set_key_for_test("team-key");
        tokio::time::timeout(Duration::from_secs(2), sends.recv())
            .await
            .expect("sent once the key arrived")
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while !sqlx::query_scalar::<_, bool>(
                "SELECT delivered_at IS NOT NULL FROM agent_completion_deliveries",
            )
            .fetch_one(&pool)
            .await
            .unwrap()
            {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the delivery is recorded");
    }

    /// A failed delivery is due again when its retry says, not on a fixed tick, and at once when
    /// another Push gets through. No worker runs here, so nothing else moves the times.
    #[tokio::test]
    async fn a_failed_push_falls_due_at_its_retry_or_when_another_gets_through() {
        let (pool, _, _, pane) = agent_pane().await;
        let key = [5; 32];
        let nonce = [1; 24];
        let token = XChaCha20Poly1305::new((&key).into())
            .encrypt(&XNonce::from(nonce), b"token".as_slice())
            .unwrap();
        unread_push(&pool, pane, "one", &nonce, &token).await;
        mark_delivery_failed(&pool, pane, "turn", "one", "offline", false)
            .await
            .unwrap();
        let retry = next_retry(&pool, &pass_start(&pool).await.unwrap())
            .await
            .unwrap()
            .unwrap();
        assert!(retry > Duration::from_secs(8) && retry <= Duration::from_secs(10));
        // A retry that fell due while a pass ran, after its start, goes at once.
        let before = "2000-01-01T00:00:00.000Z";
        sqlx::query(
            "UPDATE agent_completion_deliveries
             SET next_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 seconds')",
        )
        .execute(&pool)
        .await
        .unwrap();
        assert_eq!(
            next_retry(&pool, before).await.unwrap(),
            Some(Duration::ZERO)
        );
        mark_delivery_failed(&pool, pane, "turn", "one", "offline", false)
            .await
            .unwrap();
        assert_eq!(retry_failed_now(&pool).await.unwrap(), 1);
        assert_eq!(
            next_retry(&pool, &pass_start(&pool).await.unwrap())
                .await
                .unwrap(),
            None
        );
        assert_eq!(pending_deliveries(&pool, key).await.unwrap().0.len(), 1);
    }

    /// A token this Server cannot read never goes out, so it cannot hold the batches up: its
    /// installation is revoked until the app registers again.
    #[tokio::test]
    async fn an_unreadable_token_revokes_its_installation_instead_of_blocking_the_batch() {
        let (pool, _, _, pane) = agent_pane().await;
        unread_push(&pool, pane, "broken", &[0; 24], &[0]).await;
        let relay = Arc::new(RelayClient::new("http://127.0.0.1:9/".parse().unwrap()));
        relay.set_key_for_test("team-key");
        let push = PushNotifications::relay(relay, "https://stoa.team.example".into());
        let hub = crate::hub::Hub::new(pool.clone());
        assert!(!push.deliver_pending(&pool, &hub, [5; 32]).await.unwrap());
        let revoked: bool = sqlx::query_scalar(
            "SELECT revoked_at IS NOT NULL FROM client_installations WHERE id = 'broken'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(revoked);
        assert!(
            pending_deliveries(&pool, [5; 32])
                .await
                .unwrap()
                .0
                .is_empty()
        );
        // An app that registered again between the read and the revocation keeps its token, even
        // the same token: registering stores new bytes. Its jobs go in the next pass.
        sqlx::query(
            "UPDATE client_installations SET revoked_at = NULL, token_ciphertext = X'01'
             WHERE id = 'broken'",
        )
        .execute(&pool)
        .await
        .unwrap();
        let mut transaction = pool.begin().await.unwrap();
        assert!(
            !crate::installations::revoke_unreadable(&mut transaction, "broken", &[0])
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn dismissal_jobs_survive_delivery_read_races_and_retry_independently() {
        let (pool, _, _, pane) = agent_pane().await;
        let key = [5; 32];
        let nonce = [1; 24];
        let token = XChaCha20Poly1305::new((&key).into())
            .encrypt(&XNonce::from(nonce), b"token".as_slice())
            .unwrap();
        unread_push(&pool, pane, "one", &nonce, &token).await;
        let context = completion_context(&pool, pane, "turn")
            .await
            .unwrap()
            .unwrap();
        let job = pending_deliveries(&pool, key).await.unwrap().0.remove(0);
        let shown = completion_payload(&job.target, &context, "turn", &job.created_at);
        let created_at: String = sqlx::query_scalar(
            "SELECT created_at FROM agent_completion_events WHERE pane_id = ? AND event_key = 'turn'",
        )
        .bind(pane.to_string())
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(shown["message"]["data"]["createdAt"], created_at);
        assert!(shown["message"].get("notification").is_none());
        assert_eq!(shown["message"]["data"]["body"], "새 알림이 있습니다");
        // Simulate a read from another device while FCM's successful send is in flight.
        crate::hub::Hub::new(pool.clone())
            .route_agent_from_daemon(
                serde_json::json!({"type":"attentionCleared","paneId":pane,
                    "streamEpoch":uuid::Uuid::nil(),"runtimeSequence":10})
                .to_string(),
            )
            .await;
        let bundle: String = sqlx::query_scalar("SELECT bundle_id FROM access_devices")
            .fetch_one(&pool)
            .await
            .unwrap();
        notification_ledger::acknowledge(
            &mut pool.acquire().await.unwrap(),
            pane,
            bundle.parse().unwrap(),
            i64::MAX,
        )
        .await
        .unwrap();
        mark_delivery_complete(&pool, pane, "turn", "one", false)
            .await
            .unwrap();
        let job = pending_deliveries(&pool, key).await.unwrap().0.remove(0);
        assert!(job.dismiss);
        let dismissed = dismissal_payload(&job);
        assert_eq!(
            shown["message"]["data"]["notificationId"],
            dismissed["message"]["data"]["notificationId"]
        );
        assert!(dismissed["message"].get("notification").is_none());
        assert_ne!(
            notification_ledger::notification_id(&pane.to_string(), "turn"),
            notification_ledger::notification_id(&pane.to_string(), "next")
        );
        mark_delivery_failed(&pool, pane, "turn", "one", "offline", true)
            .await
            .unwrap();
        assert!(pending_deliveries(&pool, key).await.unwrap().0.is_empty());
        sqlx::query("UPDATE agent_completion_deliveries SET next_dismiss_attempt_at='2000'")
            .execute(&pool)
            .await
            .unwrap();
        assert!(pending_deliveries(&pool, key).await.unwrap().0[0].dismiss);
        mark_delivery_complete(&pool, pane, "turn", "one", true)
            .await
            .unwrap();
        assert!(pending_deliveries(&pool, key).await.unwrap().0.is_empty());
        assert!(
            notification_ledger::is_read(&pool, &pane.to_string(), "turn")
                .await
                .unwrap()
        );
    }

    // Android keeps these IDs to recall delivered notifications, so they must never change.
    #[test]
    fn notification_ids_are_the_events_full_identity_digest() {
        assert_eq!(
            notification_ledger::notification_id("pane", "turn"),
            "EkqBhcxhvp9JQ0zI8Y6cJzBw-Z_LaXF6SJeFsAP8h2U"
        );
        assert_eq!(
            NotificationKind::from_key(r#"question:["t1","ask"]"#),
            NotificationKind::Question
        );
        assert_eq!(
            NotificationKind::from_key(r#"error:["t1"]"#),
            NotificationKind::Error
        );
        assert_eq!(
            NotificationKind::from_key("attention:a"),
            NotificationKind::Completion
        );
    }

    #[test]
    fn logged_bodies_are_cut_on_a_character_boundary() {
        // 511 ASCII bytes and then a three-byte character across byte 512.
        let body = format!("{}완료", "a".repeat(511));
        assert_eq!(truncate_log(&body), "a".repeat(511));
        assert_eq!(truncate_log("완료"), "완료");
    }

    #[tokio::test]
    async fn stale_fcm_rejection_cannot_revoke_a_rotated_token() {
        let pool = database().await;
        sqlx::query("INSERT INTO client_installations(id,platform,shell_version,push_provider,token_hash,token_nonce,token_ciphertext,language)
                     VALUES('installation','android','0.2.45','fcm',?,zeroblob(24),X'01','en')")
            .bind(crate::crypto::token_hash("new-token")).execute(&pool).await.unwrap();
        assert!(
            !revoke_installation(&pool, "installation", "old-token")
                .await
                .unwrap()
        );
        let active: bool = sqlx::query_scalar(
            "SELECT revoked_at IS NULL AND length(token_ciphertext)>0 FROM client_installations",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(active);
        assert!(
            revoke_installation(&pool, "installation", "new-token")
                .await
                .unwrap()
        );
        let cleared: bool = sqlx::query_scalar("SELECT revoked_at IS NOT NULL AND length(token_ciphertext)=0 FROM client_installations")
            .fetch_one(&pool).await.unwrap();
        assert!(cleared);
    }

    #[tokio::test]
    async fn loads_every_active_installation_and_excludes_revoked_tokens() {
        let pool = database().await;
        let key = [5; 32];
        let cipher = XChaCha20Poly1305::new((&key).into());
        for (index, revoked) in [false, false, true].into_iter().enumerate() {
            let nonce = [index as u8 + 1; 24];
            let token = format!("token-{index}");
            let ciphertext = cipher
                .encrypt(&XNonce::from(nonce), token.as_bytes())
                .unwrap();
            sqlx::query(
                "INSERT INTO client_installations(
                    id, platform, shell_version, push_provider, token_hash,
                    token_nonce, token_ciphertext, revoked_at, language
                 ) VALUES (?, 'android', '1.0.0', 'fcm', ?, ?, ?, ?, 'en')",
            )
            .bind(format!("installation-{index}"))
            .bind(format!("hash-{index}"))
            .bind(nonce.to_vec())
            .bind(ciphertext)
            .bind(revoked.then_some("2026-01-01T00:00:00Z"))
            .execute(&pool)
            .await
            .unwrap();
        }

        let targets = active_installations(&pool, key).await.unwrap();

        assert_eq!(targets.len(), 2);
        assert_eq!(targets[0].token, "token-0");
        assert_eq!(targets[1].token, "token-1");
    }
}
