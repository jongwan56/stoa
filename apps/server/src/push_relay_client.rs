//! This Server's registration with the Push relay it sends through (`STOA_PUSH_RELAY_URL`).
//!
//! The relay lends its FCM account only to a Server that proves it serves its origin: this Server
//! makes a fresh secret, puts its hash at `/.well-known/stoa-push-relay`, and asks the relay for a
//! key naming its origin and the secret. The relay reads the hash back from the origin and checks
//! it against the secret before it answers. Anyone may read the hash while the registration is
//! under way, but only the secret, which goes to the relay alone, registers. The key is kept in
//! the database. When the relay stops accepting it, this Server registers again.

use std::{
    sync::{Mutex, PoisonError},
    time::Duration,
};

use axum::{
    extract::State,
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;
use url::Url;

use crate::{
    AppState,
    crypto::{random_token, token_hash},
};

/// The path a relay reads a registration proof, the hash of its secret, from.
pub const PROOF_PATH: &str = "/.well-known/stoa-push-relay";
const FIRST_RETRY: Duration = Duration::from_secs(60);
/// A relay takes five registrations an hour from one address, so waiting longer than a fifth of
/// an hour only delays the Server's return to Push once the relay answers again.
const LAST_RETRY: Duration = Duration::from_secs(12 * 60);

#[derive(Serialize, Deserialize)]
pub struct RegistrationRequest {
    pub origin: String,
    /// The secret whose `token_hash` the origin serves at `PROOF_PATH`.
    pub secret: String,
}

#[derive(Serialize, Deserialize)]
pub struct Registered {
    pub key: String,
}

/// The relay this Server sends Push through, and its key once it has one.
pub struct RelayClient {
    origin: Url,
    key: tokio::sync::watch::Sender<Option<String>>,
    /// The proof `PROOF_PATH` serves while a registration is under way.
    proof: Mutex<Option<String>>,
    key_lost: tokio::sync::Notify,
}

impl RelayClient {
    /// `origin` is the relay's origin, such as `https://relay.example.com/`.
    pub fn new(origin: Url) -> Self {
        Self {
            origin,
            key: tokio::sync::watch::Sender::new(None),
            proof: Mutex::new(None),
            key_lost: tokio::sync::Notify::new(),
        }
    }

    pub fn messages_url(&self) -> Url {
        self.origin
            .join("api/push-relay/messages")
            .expect("a relay origin takes a path")
    }

    fn clients_url(&self) -> Url {
        self.origin
            .join("api/push-relay/clients")
            .expect("a relay origin takes a path")
    }

    fn relay_origin(&self) -> String {
        self.origin.origin().ascii_serialization()
    }

    /// The key to send with, once registered.
    pub fn key(&self) -> Option<String> {
        self.key.borrow().clone()
    }

    /// Changes whenever the key is set or dropped.
    pub fn key_changes(&self) -> tokio::sync::watch::Receiver<Option<String>> {
        self.key.subscribe()
    }

    fn set_key(&self, key: Option<String>) {
        self.key.send_replace(key);
    }

    fn proof(&self) -> Option<String> {
        self.proof
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    fn set_proof(&self, proof: Option<String>) {
        *self.proof.lock().unwrap_or_else(PoisonError::into_inner) = proof;
    }

    #[cfg(test)]
    pub fn set_key_for_test(&self, key: &str) {
        self.set_key(Some(key.to_owned()));
    }

    /// The relay refused `key`: forget it and register again.
    pub fn key_refused(&self, key: &str) {
        let refused = self.key.send_if_modified(|current| {
            let refused = current.as_deref() == Some(key);
            if refused {
                *current = None;
            }
            refused
        });
        if refused {
            self.key_lost.notify_one();
        }
    }
}

/// `GET /.well-known/stoa-push-relay`: the proof of a registration under way.
pub async fn proof(State(state): State<AppState>) -> Response {
    match state
        .push_notifications
        .as_ref()
        .and_then(|push| push.relay_client())
        .and_then(|client| client.proof())
    {
        Some(proof) => ([(header::CONTENT_TYPE, "text/plain")], proof).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

/// Keeps this Server registered: loads the stored key, registers when there is none, and again
/// whenever the relay refuses the key.
pub fn spawn_registration(
    pool: SqlitePool,
    client: std::sync::Arc<RelayClient>,
    own_origin: String,
) {
    tokio::spawn(async move {
        let http = reqwest::Client::new();
        let relay_origin = client.relay_origin();
        // Only the key stored before this Server started is read back: any later one is a key this
        // task registered itself, so a stored key it has seen refused is never put back in use.
        let mut stored = until_ok(
            || stored_key(&pool, &relay_origin),
            |error, wait| tracing::error!(%error, retry_in = ?wait, "Push relay key could not be read"),
        )
        .await;
        'keys: loop {
            let (key, registered) = match stored.take() {
                Some(key) => (key, false),
                None => {
                    let key = until_ok(
                        || register(&http, &client, &own_origin),
                        |error, wait| tracing::warn!(relay = %relay_origin, %error, retry_in = ?wait, "Push relay registration failed"),
                    )
                    .await;
                    tracing::info!(relay = %relay_origin, "Registered with the Push relay");
                    (key, true)
                }
            };
            client.set_key(Some(key.clone()));
            let refused = client.key_lost.notified();
            tokio::pin!(refused);
            if registered {
                // Registering again would replace the key just issued, so keep it and retry
                // storing it rather than asking the relay for another, until the relay refuses it.
                let mut retries = Backoff::default();
                while let Err(error) = store_key(&pool, &relay_origin, &key).await {
                    let wait = retries.next();
                    tracing::error!(%error, retry_in = ?wait, "Push relay key could not be stored");
                    tokio::select! {
                        () = &mut refused => continue 'keys,
                        () = tokio::time::sleep(wait) => {}
                    }
                }
            }
            refused.await;
            if let Err(error) = forget_key(&pool, &relay_origin, &key).await {
                tracing::error!(%error, "Refused Push relay key could not be removed");
            }
        }
    });
}

/// Runs `attempt` until it succeeds, telling `failed` each error and how long until the next try.
/// Each call waits from `FIRST_RETRY` again, so one failure never delays another's first retry.
async fn until_ok<T, E, F>(mut attempt: impl FnMut() -> F, failed: impl Fn(&E, Duration)) -> T
where
    F: Future<Output = Result<T, E>>,
{
    let mut retries = Backoff::default();
    loop {
        match attempt().await {
            Ok(value) => return value,
            Err(error) => {
                let wait = retries.next();
                failed(&error, wait);
                tokio::time::sleep(wait).await;
            }
        }
    }
}

/// Waits that double from `FIRST_RETRY` up to `LAST_RETRY`.
struct Backoff(Duration);

impl Default for Backoff {
    fn default() -> Self {
        Self(FIRST_RETRY)
    }
}

impl Backoff {
    fn next(&mut self) -> Duration {
        let wait = self.0;
        self.0 = (wait * 2).min(LAST_RETRY);
        wait
    }
}

async fn register(
    http: &reqwest::Client,
    client: &RelayClient,
    own_origin: &str,
) -> Result<String, String> {
    let secret = random_token(32);
    client.set_proof(Some(token_hash(&secret)));
    let response = http
        .post(client.clients_url())
        .timeout(Duration::from_secs(30))
        .json(&RegistrationRequest {
            origin: own_origin.to_owned(),
            secret,
        })
        .send()
        .await;
    client.set_proof(None);
    let response = response.map_err(|error| error.to_string())?;
    let status = response.status();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        return Err(format!(
            "{status}: {}",
            crate::notifications::truncate_log(&body)
        ));
    }
    let registered: Registered = response.json().await.map_err(|error| error.to_string())?;
    Ok(registered.key)
}

async fn stored_key(pool: &SqlitePool, relay_origin: &str) -> sqlx::Result<Option<String>> {
    sqlx::query_scalar("SELECT key FROM push_relay_registration WHERE relay_origin = ?")
        .bind(relay_origin)
        .fetch_optional(pool)
        .await
}

async fn store_key(pool: &SqlitePool, relay_origin: &str, key: &str) -> sqlx::Result<()> {
    sqlx::query(
        "INSERT INTO push_relay_registration(relay_origin, key, registered_at)
         VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
         ON CONFLICT(relay_origin) DO UPDATE SET key = excluded.key, registered_at = excluded.registered_at",
    )
    .bind(relay_origin)
    .bind(key)
    .execute(pool)
    .await
    .map(|_| ())
}

async fn forget_key(pool: &SqlitePool, relay_origin: &str, key: &str) -> sqlx::Result<()> {
    sqlx::query("DELETE FROM push_relay_registration WHERE relay_origin = ? AND key = ?")
        .bind(relay_origin)
        .bind(key)
        .execute(pool)
        .await
        .map(|_| ())
}

#[cfg(test)]
mod tests {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    use super::*;
    use crate::{
        config::{FcmServiceAccount, PushRelay, ValidatedConfig},
        push_relay::RelayService,
        tests::harness::{config, database},
    };

    async fn serve(
        router: axum::Router,
        listener: tokio::net::TcpListener,
    ) -> stoa_transport::AbortTask<()> {
        stoa_transport::AbortTask(tokio::spawn(async move {
            axum::serve(
                listener,
                router.into_make_service_with_connect_info::<std::net::SocketAddr>(),
            )
            .await
            .unwrap();
        }))
    }

    /// A relay and a Server that sends through it, both serving on loopback.
    struct Setup {
        relay_pool: SqlitePool,
        pool: SqlitePool,
        origin: String,
        state: AppState,
        client: Arc<RelayClient>,
        /// Registrations the relay was asked for.
        registrations: Arc<AtomicUsize>,
        _relay: stoa_transport::AbortTask<()>,
        _server: stoa_transport::AbortTask<()>,
    }

    async fn setup() -> Setup {
        // The relay: an FCM account FCM never sees, so an accepted message fails at OAuth (502).
        let relay_pool = database().await;
        let relay_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let relay_origin = format!("http://{}", relay_listener.local_addr().unwrap());
        let mut relay_state = AppState::new(
            relay_pool.clone(),
            ValidatedConfig {
                fcm_service_account: Some(FcmServiceAccount {
                    project_id: "stoa-test".into(),
                    client_email: "push@stoa-test.iam.gserviceaccount.com".into(),
                    private_key: "not-a-key".into(),
                    token_uri: "https://oauth2.googleapis.com/token".into(),
                }),
                push_relay_service: true,
                ..config()
            },
        );
        let mut service = RelayService::default();
        service.local_origins = true;
        relay_state.push_relay_service = Some(Arc::new(service));
        let registrations = Arc::new(AtomicUsize::new(0));
        let counted = registrations.clone();
        let relay_router = crate::router(relay_state).layer(axum::middleware::from_fn(
            move |request: axum::extract::Request, next: axum::middleware::Next| {
                if request.uri().path() == "/api/push-relay/clients" {
                    counted.fetch_add(1, Ordering::SeqCst);
                }
                next.run(request)
            },
        ));
        let relay = serve(relay_router, relay_listener).await;

        // The self-hosted Server, which serves its proof while it registers.
        let pool = database().await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let state = AppState::new(
            pool.clone(),
            ValidatedConfig {
                public_url: format!("{origin}/").parse().unwrap(),
                allowed_origin: origin.clone(),
                push_relay: Some(PushRelay {
                    origin: format!("{relay_origin}/").parse().unwrap(),
                }),
                ..config()
            },
        );
        let client = state
            .push_notifications
            .as_ref()
            .unwrap()
            .relay_client()
            .unwrap();
        let server = serve(crate::router(state.clone()), listener).await;
        Setup {
            relay_pool,
            pool,
            origin,
            state,
            client,
            registrations,
            _relay: relay,
            _server: server,
        }
    }

    #[tokio::test]
    async fn a_server_registers_with_its_relay_by_itself_and_again_when_the_key_is_refused() {
        let Setup {
            relay_pool,
            pool,
            origin,
            state,
            client,
            // Bound so that both keep serving until the test ends.
            _relay,
            _server,
            ..
        } = setup().await;
        state.spawn_background_tasks();

        let registered = wait_for_key(&client, None).await;
        let stored: String = sqlx::query_scalar("SELECT key FROM push_relay_registration")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(stored, registered);
        let relayed: String = sqlx::query_scalar("SELECT origin FROM push_relay_clients")
            .fetch_one(&relay_pool)
            .await
            .unwrap();
        assert_eq!(relayed, origin);

        // The relay forgets the key; this Server notices on its next send and registers again.
        sqlx::query("DELETE FROM push_relay_clients")
            .execute(&relay_pool)
            .await
            .unwrap();
        let push = state.push_notifications.clone().unwrap();
        let payload = serde_json::json!({"message": {"token": "t".repeat(64), "data": {}}});
        assert!(push.send_payload(None, &payload).await.is_err());
        let again = wait_for_key(&client, Some(&registered)).await;
        assert_ne!(again, registered);
    }

    #[tokio::test]
    async fn a_key_that_cannot_be_stored_is_kept_until_the_relay_refuses_it() {
        let Setup {
            relay_pool,
            pool,
            state,
            client,
            registrations,
            // Bound so that both keep serving until the test ends.
            _relay,
            _server,
            ..
        } = setup().await;
        sqlx::query(
            "CREATE TRIGGER no_room BEFORE INSERT ON push_relay_registration
             BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END",
        )
        .execute(&pool)
        .await
        .unwrap();
        state.spawn_background_tasks();

        let registered = wait_for_key(&client, None).await;
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert_eq!(registrations.load(Ordering::SeqCst), 1);
        assert_eq!(client.key().as_deref(), Some(registered.as_str()));

        // A refused key stops the wait to store it: this Server registers again at once.
        sqlx::query("DELETE FROM push_relay_clients")
            .execute(&relay_pool)
            .await
            .unwrap();
        let push = state.push_notifications.clone().unwrap();
        let payload = serde_json::json!({"message": {"token": "t".repeat(64), "data": {}}});
        assert!(push.send_payload(None, &payload).await.is_err());
        let again = wait_for_key(&client, Some(&registered)).await;
        assert_ne!(again, registered);
        assert_eq!(registrations.load(Ordering::SeqCst), 2);
    }

    /// Waits until the client holds a key other than `previous`.
    async fn wait_for_key(client: &RelayClient, previous: Option<&str>) -> String {
        for _ in 0..200 {
            if let Some(key) = client.key()
                && Some(key.as_str()) != previous
            {
                return key;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("the Server never registered with its relay");
    }
}
