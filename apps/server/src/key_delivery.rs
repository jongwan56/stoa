//! Serialization point for key-state changes and the final forwarding of protected bytes.
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use sqlx::{Sqlite, SqlitePool, Transaction};
use stoa_domain::DaemonId;
use tokio::sync::{OwnedRwLockReadGuard, OwnedRwLockWriteGuard, RwLock};
use uuid::Uuid;

use crate::{AppError, AppResult, hub::Hub};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct Epoch {
    generation: Option<u32>,
    revision: u64,
    rotating: bool,
    reset_until: Option<i64>,
}

impl Epoch {
    pub(crate) fn accepts(self, generation: u32) -> bool {
        !self.rotating
            && self
                .reset_until
                .is_none_or(|until| until <= crate::hub::unix_time() as i64)
            && self.generation == Some(generation)
    }

    pub(crate) fn active(self) -> bool {
        self.generation
            .is_some_and(|generation| self.accepts(generation))
    }

    pub(crate) fn revision(self) -> u64 {
        self.revision
    }
}

pub(crate) struct Queued<T> {
    pub(crate) frame: T,
    pub(crate) epoch: Option<Epoch>,
}

impl Read<'_> {
    pub(crate) async fn current(&self, host: DaemonId, epoch: Option<Epoch>) -> bool {
        match epoch {
            Some(epoch) => self.epoch(host).await.ok() == Some(epoch) && epoch.active(),
            None => true, // Guest streams and content-free detach frames have no Host generation.
        }
    }
}

#[derive(Default)]
pub(crate) struct KeyDelivery {
    barrier: Arc<RwLock<()>>,
    epochs: std::sync::Mutex<HashMap<DaemonId, Epoch>>,
}

/// A new Host value admitted under the active generation and held through delivery.
#[derive(Debug, serde::Serialize)]
#[serde(transparent)]
pub struct CheckedActiveSealed {
    value: stoa_protocol::Sealed,
    #[serde(skip)]
    permit: Arc<OwnedRwLockReadGuard<()>>,
}

/// A value fetched from durable storage for a device that still has access to its Host.
#[derive(Debug, serde::Serialize)]
#[serde(transparent)]
pub struct CheckedStoredSealed {
    value: stoa_protocol::Sealed,
    #[serde(skip)]
    _permit: Arc<OwnedRwLockReadGuard<()>>,
}

pub(crate) struct StoredRead {
    generations: HashSet<(DaemonId, u32)>,
    permit: Arc<OwnedRwLockReadGuard<()>>,
}

impl StoredRead {
    pub(crate) fn check(
        &self,
        host: DaemonId,
        site: crate::sealed_sites::ClientSite,
        value: stoa_protocol::Sealed,
    ) -> AppResult<CheckedStoredSealed> {
        if !site.accepts(&value) {
            return Err(AppError::internal("invalid purpose for stored Host value"));
        }
        if !self.generations.contains(&(host, value.parts().0)) {
            return Err(AppError::KeyGenerationStale);
        }
        Ok(CheckedStoredSealed {
            value,
            _permit: self.permit.clone(),
        })
    }
}

impl CheckedActiveSealed {
    pub(crate) fn error_response(
        &self,
        status: axum::http::StatusCode,
        code: &str,
        message: &str,
        daemon: DaemonId,
        request_id: Uuid,
    ) -> axum::response::Response {
        #[derive(serde::Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Failure<'a> {
            code: &'a str,
            message: &'a str,
            daemon_id: DaemonId,
            request_id: Uuid,
            detail: &'a CheckedActiveSealed,
        }
        use axum::response::IntoResponse;
        match guarded_response(
            Failure {
                code,
                message,
                daemon_id: daemon,
                request_id,
                detail: self,
            },
            self.permit.clone(),
        ) {
            Ok(mut response) => {
                *response.status_mut() = status;
                response
            }
            Err(error) => error.into_response(),
        }
    }
}

#[derive(serde::Serialize)]
#[serde(transparent)]
pub(crate) struct CheckedAgentFrame {
    text: String,
    #[serde(skip)]
    _permit: Arc<OwnedRwLockReadGuard<()>>,
}

pub(crate) struct Read<'a> {
    permit: Arc<OwnedRwLockReadGuard<()>>,
    delivery: &'a KeyDelivery,
    pool: &'a SqlitePool,
}

pub(crate) struct Write {
    permit: OwnedRwLockWriteGuard<()>,
    delivery: Arc<KeyDelivery>,
}

impl KeyDelivery {
    pub(crate) async fn read<'a>(&'a self, pool: &'a SqlitePool) -> Read<'a> {
        Read {
            permit: Arc::new(self.barrier.clone().read_owned().await),
            delivery: self,
            pool,
        }
    }

    /// Take the delivery barrier before SQLite's writer reservation. Readers can query
    /// SQLite while forwarding, so taking these in the reverse order can deadlock.
    pub(crate) async fn begin(
        self: &Arc<Self>,
        pool: &SqlitePool,
    ) -> AppResult<(Write, Transaction<'static, Sqlite>)> {
        let permit = self.barrier.clone().write_owned().await;
        let tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        Ok((
            Write {
                permit,
                delivery: self.clone(),
            },
            tx,
        ))
    }
}

impl Write {
    pub(crate) async fn commit(
        self,
        hub: &Hub,
        tx: Transaction<'static, Sqlite>,
        hosts: &[DaemonId],
        reset: Option<DaemonId>,
    ) -> AppResult<()> {
        let Self { delivery, permit } = self;
        let hub = hub.clone();
        let hosts = hosts.to_vec();
        // The caller can disconnect while SQLite is committing. The barrier must outlive
        // the commit and invalidation even when its HTTP request is canceled.
        tokio::spawn(async move {
            let _permit = permit;
            tx.commit().await?;
            {
                let mut epochs = delivery.epochs.lock().expect("Host delivery epochs");
                for host in &hosts {
                    epochs.remove(host);
                }
            }
            hub.sessions_changed();
            hub.invalidate_runtime_keys(&hosts).await;
            if let Some(host) = reset {
                hub.clear_daemon_keys_missing(host).await;
            }
            for host in hosts {
                hub.host_keys_changed(host);
            }
            Ok(())
        })
        .await
        .map_err(|_| AppError::internal("Host delivery commit stopped"))?
    }
}

impl Read<'_> {
    pub(crate) async fn epoch(&self, host: DaemonId) -> AppResult<Epoch> {
        if let Some(epoch) = self
            .delivery
            .epochs
            .lock()
            .expect("Host delivery epochs")
            .get(&host)
        {
            return Ok(*epoch);
        }
        let (generation, revision, rotating, reset_until) =
            sqlx::query_as::<_, (Option<u32>, i64, bool, Option<i64>)>(
                "SELECT k.generation, d.removal_revision, d.rotation_pending,
                        (SELECT MAX(unixepoch(r.expires_at)) FROM daemon_key_resets r
                         WHERE r.daemon_id = d.id AND r.state = 'pending')
                 FROM daemons d LEFT JOIN host_key_generations k
                   ON d.id = k.daemon_id AND k.state = 'active'
                 WHERE d.id = ?",
            )
            .bind(host.to_string())
            .fetch_optional(self.pool)
            .await?
            .ok_or(AppError::NotFound)?;
        let epoch = Epoch {
            generation,
            revision: revision
                .try_into()
                .map_err(|_| AppError::internal("invalid Host removal revision"))?,
            rotating,
            reset_until,
        };
        self.delivery
            .epochs
            .lock()
            .expect("Host delivery epochs")
            .insert(host, epoch);
        Ok(epoch)
    }

    pub(crate) async fn require(&self, host: DaemonId, generation: u32) -> AppResult<Epoch> {
        let epoch = self.epoch(host).await?;
        if epoch.accepts(generation) {
            Ok(epoch)
        } else if epoch.rotating
            || epoch
                .reset_until
                .is_some_and(|until| until > crate::hub::unix_time() as i64)
        {
            Err(AppError::KeyRotating)
        } else {
            Err(AppError::KeyGenerationStale)
        }
    }

    pub(crate) async fn check(
        &self,
        host: DaemonId,
        value: stoa_protocol::Sealed,
        expected: Option<Epoch>,
    ) -> AppResult<CheckedActiveSealed> {
        let current = self.require(host, value.parts().0).await?;
        if expected.is_some_and(|epoch| current != epoch) {
            return Err(AppError::KeyGenerationStale);
        }
        Ok(CheckedActiveSealed {
            value,
            permit: self.permit.clone(),
        })
    }

    /// Check the device against the committed grants while holding the same permit that guards
    /// membership changes, resets and retirement. Load the readable generations once per response.
    pub(crate) async fn stored(&self, session_hash: &str) -> AppResult<StoredRead> {
        let access = crate::access::device_access(self.pool, session_hash)
            .await?
            .ok_or(AppError::Unauthorized)?;
        let rows: Vec<(String, u32)> = sqlx::query_as(
            "SELECT g.daemon_id, g.generation
             FROM host_key_generations g
             JOIN access_grants a ON a.daemon_id = g.daemon_id
             WHERE a.bundle_id = ? AND g.state IN ('active', 'retiring')",
        )
        .bind(access.device.bundle_id.to_string())
        .fetch_all(self.pool)
        .await?;
        let generations = rows
            .into_iter()
            .map(|(host, generation)| {
                host.parse()
                    .map(|host| (host, generation))
                    .map_err(|_| AppError::internal("invalid stored Host ID"))
            })
            .collect::<AppResult<_>>()?;
        Ok(StoredRead {
            generations,
            permit: self.permit.clone(),
        })
    }

    pub(crate) async fn agent_frame(
        &self,
        host: DaemonId,
        epoch: Option<Epoch>,
        text: String,
    ) -> AppResult<CheckedAgentFrame> {
        if !self.current(host, epoch).await {
            return Err(AppError::KeyGenerationStale);
        }
        if let Some(generation) = crate::websocket::agent_global_generation(&text) {
            if epoch.is_none() {
                return Err(AppError::Forbidden);
            }
            self.require(host, generation).await?;
        }
        Ok(CheckedAgentFrame {
            text,
            _permit: self.permit.clone(),
        })
    }

    /// A queued control message can outlive the transaction that created it.
    pub(crate) async fn pairing_exists(
        &self,
        host: DaemonId,
        invite: Uuid,
        device: Uuid,
    ) -> AppResult<bool> {
        Ok(sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM pending_pairings
             WHERE daemon_id = ? AND invite_id = ? AND device_id = ? AND NOT rejected
               AND hello IS NOT NULL AND accept IS NULL
               AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))",
        )
        .bind(host.to_string())
        .bind(invite.to_string())
        .bind(device.to_string())
        .fetch_one(self.pool)
        .await?)
    }
}

/// Converts an inbound Daemon failure into a client-safe error, preserving the clear code
/// when the optional diagnostic belongs to an old or paused generation.
pub(crate) async fn host_failure(
    hub: &Hub,
    pool: &SqlitePool,
    daemon: DaemonId,
    request_id: Uuid,
    failure: stoa_protocol::HostControlFailure,
) -> AppError {
    let detail = match failure.detail {
        Some(value) if value.parts().1 == "rpc.error" => hub
            .key_delivery
            .read(pool)
            .await
            .check(daemon, value, None)
            .await
            .ok(),
        _ => None,
    };
    AppError::HostFailure {
        daemon,
        request_id,
        code: failure.code,
        detail,
    }
}

mod client_response {
    pub trait Checked {}

    impl Checked for stoa_protocol::HostRpcResult<super::CheckedActiveSealed> {}
    impl Checked
        for stoa_protocol::StoredBootstrap<super::CheckedActiveSealed, super::CheckedStoredSealed>
    {
    }
    impl Checked for stoa_protocol::BootstrapSnapshot<super::CheckedActiveSealed> {}
    impl Checked for stoa_protocol::Versions<super::CheckedStoredSealed> {}
    impl Checked for Vec<stoa_protocol::StoredIdentityView<super::CheckedStoredSealed>> {}
    impl Checked for Vec<stoa_protocol::StoredClosedItem<super::CheckedStoredSealed>> {}
    // These carry HPKE envelopes or an opaque invitation ring, not Host content values.
    impl Checked for stoa_protocol::HostKeyView {}
    impl Checked for Option<stoa_protocol::PairAccept> {}
    impl Checked for stoa_protocol::AccessRedeemResult {}
    // Sibling deliveries are sealed for one device by another, not with the Host key.
    impl Checked for stoa_protocol::DeviceMessageList {}
}

// Retain admission through the HTTP body's handoff, just as relay writers retain it through send.
pub(crate) fn response<T: serde::Serialize + client_response::Checked>(
    value: T,
    read: Read<'_>,
) -> AppResult<axum::response::Response> {
    guarded_response(value, read.permit)
}

fn guarded_response(
    value: impl serde::Serialize,
    permit: Arc<OwnedRwLockReadGuard<()>>,
) -> AppResult<axum::response::Response> {
    use axum::response::IntoResponse;
    let bytes =
        serde_json::to_vec(&value).map_err(|_| AppError::internal("encode protected response"))?;
    let body = axum::body::Body::from_stream(futures_util::stream::once(async move {
        let _permit = permit;
        Ok::<_, std::convert::Infallible>(bytes)
    }));
    Ok((
        [(axum::http::header::CONTENT_TYPE, "application/json")],
        body,
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn membership_commit_waits_for_admitted_delivery_and_drops_old_runtime() {
        let pool = crate::tests::harness::database().await;
        let host = crate::tests::harness::add_host(&pool).await;
        let hub = Hub::new(pool.clone());
        sqlx::query(
            "INSERT INTO host_key_generations
             (daemon_id, generation, state, removal_revision, previous_active, commitment, signature)
             VALUES (?, 1, 'active', 0, 0, 'fixture', 'fixture')",
        )
        .bind(host.to_string())
        .execute(&pool)
        .await
        .unwrap();
        let sealed = stoa_protocol::Sealed::try_from(
            "e1.1.runtime.agentState.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA".to_owned(),
        )
        .unwrap();
        let admitted = hub.key_delivery.read(&pool).await;
        let epoch = admitted.require(host, 1).await.unwrap();
        hub.set_sealed_runtime(host, sealed, None, None).await;
        let committing = {
            let hub = hub.clone();
            let pool = pool.clone();
            tokio::spawn(async move {
                let (change, mut tx) = hub.key_delivery.begin(&pool).await.unwrap();
                sqlx::query(
                    "UPDATE daemons SET removal_revision = 1, rotation_pending = 1 WHERE id = ?",
                )
                .bind(host.to_string())
                .execute(&mut *tx)
                .await
                .unwrap();
                change.commit(&hub, tx, &[host], None).await.unwrap();
            })
        };
        tokio::task::yield_now().await;
        assert!(!committing.is_finished());
        assert!(admitted.current(host, Some(epoch)).await);
        drop(admitted);
        committing.await.unwrap();
        let delivery = hub.key_delivery.read(&pool).await;
        assert!(!delivery.current(host, Some(epoch)).await);
        assert!(matches!(
            delivery.require(host, 1).await,
            Err(AppError::KeyRotating)
        ));
        assert!(
            hub.sealed_runtime(&crate::access::Scope::new([host].into()))
                .await
                .is_empty()
        );
    }
    #[tokio::test]
    async fn authorized_device_can_read_only_active_and_retiring_storage() {
        use crate::{sealed_sites::ClientSite, tests::harness};

        let pool = harness::database().await;
        let host = harness::add_host(&pool).await;
        harness::add_device(&pool, "allowed-reader", &[host]).await;
        harness::add_device(&pool, "other-reader", &[]).await;
        let allowed = crate::crypto::token_hash("allowed-reader");
        let other = crate::crypto::token_hash("other-reader");
        let hub = Hub::new(pool.clone());

        for (generation, state) in [
            (1, "retired"),
            (2, "retiring"),
            (3, "active"),
            (4, "abandoned"),
        ] {
            sqlx::query(
                "INSERT INTO host_key_generations
                 (daemon_id, generation, state, removal_revision, previous_active, commitment, signature)
                 VALUES (?, ?, ?, 0, 0, 'fixture', 'fixture')",
            )
            .bind(host.to_string())
            .bind(generation)
            .bind(state)
            .execute(&pool)
            .await
            .unwrap();
        }
        let sealed = |generation| {
            format!("e1.{generation}.notice.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
                .try_into()
                .unwrap()
        };

        let delivery = hub.key_delivery.read(&pool).await;
        let stored = delivery.stored(&allowed).await.unwrap();
        assert!(stored.check(host, ClientSite::Notice, sealed(2)).is_ok());
        assert!(stored.check(host, ClientSite::Notice, sealed(3)).is_ok());
        assert!(stored.check(host, ClientSite::Notice, sealed(1)).is_err());
        assert!(stored.check(host, ClientSite::Notice, sealed(4)).is_err());
        assert!(
            stored
                .check(host, ClientSite::MaintenanceDetail, sealed(2))
                .is_err()
        );
        assert!(delivery.check(host, sealed(2), None).await.is_err());
        assert!(delivery.check(host, sealed(3), None).await.is_ok());
        assert!(
            delivery
                .stored(&other)
                .await
                .unwrap()
                .check(host, ClientSite::Notice, sealed(2))
                .is_err()
        );
        drop(stored);
        drop(delivery);

        crate::access::remove_device_by_hash(&pool, &allowed, &hub)
            .await
            .unwrap();
        let delivery = hub.key_delivery.read(&pool).await;
        assert!(matches!(
            delivery.stored(&allowed).await,
            Err(AppError::Unauthorized)
        ));
    }

    #[tokio::test]
    async fn host_failure_carries_only_a_current_checked_error_detail() {
        use axum::response::IntoResponse;
        use stoa_protocol::{HostControlErrorCode, HostControlFailure};
        let pool = crate::tests::harness::database().await;
        let host = crate::tests::harness::add_host(&pool).await;
        let hub = Hub::new(pool.clone());
        sqlx::query(
            "INSERT INTO host_key_generations
             (daemon_id, generation, state, removal_revision, previous_active, commitment, signature)
             VALUES (?, 1, 'active', 0, 0, 'fixture', 'fixture')",
        ).bind(host.to_string()).execute(&pool).await.unwrap();
        let request_id = Uuid::now_v7();
        let wire = "e1.1.rpc.error.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        let failure = || HostControlFailure {
            code: HostControlErrorCode::ForceMoveFailed,
            detail: Some(wire.to_owned().try_into().unwrap()),
        };
        let before = host_failure(&hub, &pool, host, request_id, failure())
            .await
            .into_response();
        let json: serde_json::Value = crate::tests::harness::response_json(before).await;
        assert_eq!(json["detail"], wire);
        assert_eq!(json["requestId"], request_id.to_string());
        let (change, mut tx) = hub.key_delivery.begin(&pool).await.unwrap();
        sqlx::query("UPDATE daemons SET rotation_pending = 1 WHERE id = ?")
            .bind(host.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        change.commit(&hub, tx, &[host], None).await.unwrap();
        let after = host_failure(&hub, &pool, host, request_id, failure())
            .await
            .into_response();
        let json: serde_json::Value = crate::tests::harness::response_json(after).await;
        assert_eq!(json["code"], "force_move_failed");
        assert!(json.get("detail").is_none());
    }
}
