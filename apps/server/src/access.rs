//! Who may use which Daemon: a registered device uses the Daemons allowed to its bundle, the
//! devices of one person.

use std::collections::HashSet;

use axum::http::HeaderMap;
use sqlx::{Row, SqlitePool};
use stoa_domain::{DaemonId, PaneId};
use uuid::Uuid;

use crate::{
    AppState, auth,
    error::{AppError, AppResult},
};

/// Days a remembered device stays registered without activity, matching its cookie's `Max-Age`.
pub(crate) const DEVICE_IDLE_DAYS: i64 = 14;

/// SQL: the time an `access_devices` row (its `kind` in scope) must have been active after, at
/// `$now`, to still count. A temporary device lasts two hours without activity and a remembered
/// one `DEVICE_IDLE_DAYS`; one idle longer has lapsed, signs in and approves nothing, and the sweep
/// deletes it.
macro_rules! device_lapse {
    ($now:literal) => {
        concat!(
            "strftime('%Y-%m-%dT%H:%M:%fZ', ",
            $now,
            ", CASE kind WHEN 'temporary' THEN '-2 hours' ELSE '-14 days' END)"
        )
    };
}
pub(crate) use device_lapse;

/// The Daemons a session may use.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Scope(HashSet<DaemonId>);

impl Scope {
    pub fn new(daemons: HashSet<DaemonId>) -> Self {
        Self(daemons)
    }

    pub(crate) fn daemons(&self) -> &HashSet<DaemonId> {
        &self.0
    }

    pub fn allows(&self, daemon_id: DaemonId) -> bool {
        self.0.contains(&daemon_id)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DeviceKind {
    Device,
    /// Registered without being remembered: ends with the browser window or two idle hours.
    Temporary,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DeviceAccess {
    pub id: Uuid,
    pub bundle_id: Uuid,
    pub kind: DeviceKind,
}

/// An authenticated session and the Daemons it may use.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Access {
    /// The hash of the device's session cookie.
    pub session_hash: String,
    pub scope: Scope,
    pub device: DeviceAccess,
    /// When the device lapses unless it is used again first.
    pub lapses_at: tokio::time::Instant,
}

impl Access {
    pub fn allows(&self, daemon_id: DaemonId) -> bool {
        self.scope.allows(daemon_id)
    }

    /// Fails as Not Found, so a device learns nothing of the Daemons it may not use.
    pub fn require_daemon(&self, daemon_id: DaemonId) -> AppResult<()> {
        if self.allows(daemon_id) {
            Ok(())
        } else {
            Err(AppError::NotFound)
        }
    }

    /// The Daemon of a Pane this session may use.
    pub async fn require_pane(&self, pool: &SqlitePool, pane_id: PaneId) -> AppResult<DaemonId> {
        let daemon_id = crate::panes::pane_daemon(pool, pane_id).await?;
        self.require_daemon(daemon_id)?;
        Ok(daemon_id)
    }
}

pub async fn authenticate(state: &AppState, headers: &HeaderMap) -> AppResult<Option<Access>> {
    match auth::session_hash(state.config.session_cookie(), headers) {
        Some(hash) => device_access(&state.pool, &hash).await,
        None => Ok(None),
    }
}

pub async fn require_access(state: &AppState, headers: &HeaderMap) -> AppResult<Access> {
    authenticate(state, headers)
        .await?
        .ok_or(AppError::Unauthorized)
}

pub(crate) const EXPECTED_DEVICE_HEADER: &str = "x-stoa-device";

/// Device-bound writes use the ID already known to the requesting tab. Cookie lookup
/// alone would silently act as a different device after a cross-tab registration.
pub(crate) fn expected_device(headers: &HeaderMap) -> AppResult<Option<Uuid>> {
    let value = headers
        .get(EXPECTED_DEVICE_HEADER)
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| AppError::invalid("missing expected device"))?;
    if value == "none" {
        Ok(None)
    } else {
        value
            .parse()
            .map(Some)
            .map_err(|_| AppError::invalid("invalid expected device"))
    }
}

pub(crate) async fn require_device(state: &AppState, headers: &HeaderMap) -> AppResult<Access> {
    let expected =
        expected_device(headers)?.ok_or_else(|| AppError::invalid("expected registered device"))?;
    authenticate(state, headers)
        .await?
        .filter(|access| access.device.id == expected)
        .ok_or(AppError::DeviceChanged)
}

/// The access a socket's session has now, so a long-lived socket follows revoked devices and
/// changed grants.
pub async fn reauthenticate(state: &AppState, session_hash: &str) -> AppResult<Option<Access>> {
    device_access(&state.pool, session_hash).await
}

/// Follows the session of a long-lived socket or stream. Take it with `Hub::watch_sessions`
/// before authenticating, so a change committed after that check still wakes it.
pub struct SessionWatch {
    changes: tokio::sync::watch::Receiver<u64>,
    /// `changed` resolved, and the session has not been read since.
    unread: bool,
}

impl SessionWatch {
    pub(crate) fn new(changes: tokio::sync::watch::Receiver<u64>) -> Self {
        Self {
            changes,
            unread: false,
        }
    }

    /// Resolves once `access` may no longer hold: a change that can end sessions or move grants
    /// was committed, or the device reached its lapse without being used. The session stays
    /// stale until `reauthenticate` reads it.
    pub async fn changed(&mut self, access: &Access) -> AppResult<()> {
        tokio::select! {
            result = self.committed() => result?,
            () = tokio::time::sleep_until(access.lapses_at) => {}
        }
        self.unread = true;
        Ok(())
    }

    /// Resolves once a change that can end sessions or move grants was committed.
    pub async fn committed(&mut self) -> AppResult<()> {
        self.changes
            .changed()
            .await
            .map_err(|_| AppError::internal("session changes stopped"))
    }

    /// Whether `changed` would resolve at once.
    pub fn is_stale(&self, access: &Access) -> bool {
        self.unread
            || self.changes.has_changed().unwrap_or(true)
            || tokio::time::Instant::now() >= access.lapses_at
    }

    /// The session's access now, or `None` once it ended. Every change so far counts as seen.
    pub async fn reauthenticate(
        &mut self,
        pool: &SqlitePool,
        session_hash: &str,
    ) -> AppResult<Option<Access>> {
        self.changes.borrow_and_update();
        self.unread = false;
        device_access(pool, session_hash).await
    }

    /// Resolves once the session ends or the Daemons it may use differ from `access`'s.
    pub async fn ended(mut self, pool: SqlitePool, mut access: Access) -> AppResult<()> {
        loop {
            self.changed(&access).await?;
            match self.reauthenticate(&pool, &access.session_hash).await? {
                Some(current) if current.scope == access.scope => access = current,
                _ => return Ok(()),
            }
        }
    }
}

/// Whether a device is told about an Agent Pane's turns: it may use the Pane's Daemon and either
/// wants every notification of it, belongs to whoever last asked the Pane for work, or nobody
/// has asked yet.
pub async fn notifies(pool: &SqlitePool, pane_id: PaneId, device_id: Uuid) -> AppResult<bool> {
    Ok(sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(
            SELECT 1 FROM access_devices d
            JOIN access_grants g ON g.bundle_id = d.bundle_id
            JOIN workspaces w ON w.daemon_id = g.daemon_id
            JOIN tabs t ON t.workspace_id = w.id
            JOIN panes p ON p.tab_id = t.id AND p.id = ?1
            WHERE d.id = ?2 AND (
                d.notify_all = 1
                OR NOT EXISTS (SELECT 1 FROM access_pane_requesters r WHERE r.pane_id = ?1)
                OR d.bundle_id IN (SELECT r.bundle_id FROM access_pane_requesters r
                                  WHERE r.pane_id = ?1)))",
    )
    .bind(pane_id.to_string())
    .bind(device_id.to_string())
    .fetch_one(pool)
    .await?)
}

/// Unregisters the device with this cookie hash, and its bundle once no device is left in it.
pub async fn remove_device_by_hash(
    pool: &SqlitePool,
    session_hash: &str,
    hub: &crate::hub::Hub,
) -> AppResult<Vec<DaemonId>> {
    let (key_change, mut transaction) = hub.key_delivery.begin(pool).await?;
    let removed: Vec<(String, String)> = sqlx::query_as(
        "SELECT g.daemon_id, d.id FROM access_devices d JOIN access_grants g ON d.bundle_id = g.bundle_id
         WHERE d.token_hash = ?",
    ).bind(session_hash).fetch_all(&mut *transaction).await?;
    let hosts = crate::host_membership::record(&mut transaction, removed).await?;
    let bundle: Option<String> =
        sqlx::query_scalar("DELETE FROM access_devices WHERE token_hash = ? RETURNING bundle_id")
            .bind(session_hash)
            .fetch_optional(&mut *transaction)
            .await?;
    if let Some(bundle) = bundle {
        remove_empty_bundle(&mut transaction, &bundle).await?;
    }
    key_change.commit(hub, transaction, &hosts, None).await?;
    Ok(hosts)
}

/// Drops a bundle, and with it its grants, once it has no device.
pub(crate) async fn remove_empty_bundle(
    transaction: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    bundle_id: &str,
) -> AppResult<()> {
    sqlx::query(
        "DELETE FROM access_bundles WHERE id = ?
           AND NOT EXISTS (SELECT 1 FROM access_devices WHERE bundle_id = ?)",
    )
    .bind(bundle_id)
    .bind(bundle_id)
    .execute(&mut **transaction)
    .await?;
    Ok(())
}

/// The device with this cookie hash, unless it has been idle too long.
pub(crate) async fn device_access(
    pool: &SqlitePool,
    session_hash: &str,
) -> AppResult<Option<Access>> {
    let row = sqlx::query(concat!(
        "SELECT id, bundle_id, kind,
                (julianday(last_active_at) - julianday(",
        device_lapse!("'now'"),
        ")) * 86400.0 AS remaining
         FROM access_devices
         WHERE token_hash = ? AND last_active_at > ",
        device_lapse!("'now'")
    ))
    .bind(session_hash)
    .fetch_optional(pool)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let remaining: f64 = row.try_get("remaining")?;
    let lapses_at = tokio::time::Instant::now()
        + std::time::Duration::try_from_secs_f64(remaining)
            .map_err(|error| AppError::internal(format!("device lapse: {error}")))?;
    let bundle_id: String = row.try_get("bundle_id")?;
    let daemons =
        sqlx::query_scalar::<_, String>("SELECT daemon_id FROM access_grants WHERE bundle_id = ?")
            .bind(&bundle_id)
            .fetch_all(pool)
            .await?
            .iter()
            .map(|value| parse_uuid(value).map(DaemonId::from_uuid))
            .collect::<AppResult<HashSet<_>>>()?;
    Ok(Some(Access {
        session_hash: session_hash.to_owned(),
        scope: Scope(daemons),
        device: DeviceAccess {
            id: parse_uuid(&row.try_get::<String, _>("id")?)?,
            bundle_id: parse_uuid(&bundle_id)?,
            kind: match row.try_get::<String, _>("kind")?.as_str() {
                "temporary" => DeviceKind::Temporary,
                _ => DeviceKind::Device,
            },
        },
        lapses_at,
    }))
}

fn parse_uuid(value: &str) -> AppResult<Uuid> {
    value
        .parse()
        .map_err(|error| AppError::internal(format!("stored access ID: {error}")))
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;
    use crate::tests::harness;

    async fn add_device(pool: &SqlitePool, kind: &str, idle: &str, daemons: &[DaemonId]) -> String {
        let bundle = Uuid::now_v7().to_string();
        sqlx::query("INSERT INTO access_bundles (id) VALUES (?)")
            .bind(&bundle)
            .execute(pool)
            .await
            .unwrap();
        let hash = format!("hash-{}", Uuid::now_v7());
        sqlx::query(
            "INSERT INTO access_devices (id, bundle_id, name, kind, token_hash, last_active_at,
                 encryption_key)
             VALUES (?, ?, 'Phone', ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?), 'key')",
        )
        .bind(Uuid::now_v7().to_string())
        .bind(&bundle)
        .bind(kind)
        .bind(&hash)
        .bind(idle)
        .execute(pool)
        .await
        .unwrap();
        for daemon in daemons {
            sqlx::query("INSERT INTO access_grants (bundle_id, daemon_id) VALUES (?, ?)")
                .bind(&bundle)
                .bind(daemon.to_string())
                .execute(pool)
                .await
                .unwrap();
        }
        hash
    }

    #[tokio::test]
    async fn a_device_sees_its_bundles_daemons_until_it_idles_out() {
        let pool = harness::database().await;
        let allowed = harness::add_host(&pool).await;
        let other = harness::add_host(&pool).await;
        let active = add_device(&pool, "device", "-13 days", &[allowed]).await;
        let access = device_access(&pool, &active).await.unwrap().unwrap();
        assert!(access.allows(allowed));
        assert!(!access.allows(other));
        assert!(matches!(
            access.require_daemon(other),
            Err(AppError::NotFound)
        ));
        let idle = add_device(&pool, "device", "-15 days", &[allowed]).await;
        assert!(device_access(&pool, &idle).await.unwrap().is_none());
        let temporary = add_device(&pool, "temporary", "-1 hours", &[allowed]).await;
        let temporary = device_access(&pool, &temporary).await.unwrap().unwrap();
        assert_eq!(temporary.device.kind, DeviceKind::Temporary);
        let left = temporary.lapses_at - tokio::time::Instant::now();
        assert!(
            (Duration::from_secs(59 * 60)..=Duration::from_secs(3600)).contains(&left),
            "{left:?}"
        );
        let left = access.lapses_at - tokio::time::Instant::now();
        assert!(
            (Duration::from_secs(86400 - 60)..=Duration::from_secs(86400)).contains(&left),
            "{left:?}"
        );
        let lapsed = add_device(&pool, "temporary", "-3 hours", &[allowed]).await;
        assert!(device_access(&pool, &lapsed).await.unwrap().is_none());
    }
}
