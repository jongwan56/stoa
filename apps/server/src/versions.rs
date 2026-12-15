use crate::{AppResult, AppState};
use axum::{extract::State, http::HeaderMap, response::Response};
use std::{
    collections::HashMap,
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use stoa_domain::DaemonId;
use stoa_domain::PaneId;
use stoa_protocol::{
    BuildVersion, DaemonActivity, DaemonUpdateState, DaemonVersion, ReleaseProduct, ReleaseVersion,
    Versions,
};

/// Version and commit of the running Server as supplied by the release image.
pub fn server_build() -> BuildVersion {
    crate::config::server_build()
}

pub(crate) async fn get(State(state): State<AppState>, headers: HeaderMap) -> AppResult<Response> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let latest = latest_release_at(&state, ReleaseProduct::Daemon, now).await;
    let runtime = state.hub.daemon_runtime_info().await;
    let latest_android = latest_release_at(&state, ReleaseProduct::Android, now).await;
    let delivery = state.hub.key_delivery.read(&state.pool).await;
    let access = crate::access::require_access(&state, &headers).await?;
    let stored = delivery.stored(&access.session_hash).await?;
    let maintenance = state.hub.daemon_maintenance().await;
    let daemon_ids = access.scope.daemons();
    let activity = daemon_activity(
        &state.pool,
        daemon_ids,
        &state.hub.active_agent_panes().await,
    )
    .await?;
    let mut daemons = HashMap::new();
    for &id in daemon_ids {
        let live = runtime.get(&id);
        let version = live.and_then(|info| info.version.clone());
        let operation = maintenance.get(&id);
        let update = update_status(
            version.as_deref(),
            latest.as_ref().and_then(|r| r.version.as_deref()),
        );
        let maintenance = if let Some(operation) = operation {
            let detail = match operation.detail.clone() {
                Some(detail) => stored
                    .check(
                        id,
                        crate::sealed_sites::ClientSite::MaintenanceDetail,
                        detail,
                    )
                    .ok(),
                None => None,
            };
            Some(operation.view(detail))
        } else {
            None
        };
        daemons.insert(
            id,
            DaemonVersion {
                version,
                update,
                maintenance,
                activity: activity.get(&id).cloned().unwrap_or_default(),
                hosts: live.map(|info| info.hosts.clone()).unwrap_or_default(),
            },
        );
    }
    crate::key_delivery::response(
        Versions {
            server: server_build(),
            web: read_small::<BuildVersion>(&state.config.web_root.join("build-info.json")).await,
            latest_daemon: latest,
            latest_android,
            daemons,
        },
        delivery,
    )
}

/// Follows what `/api/versions` reports without a clock. It wakes when clients are told of a
/// change, when the release collector writes beside the files this Server keeps or a mirrored
/// list is read, and when something lapses on its own: a fresh release turning stale, a running
/// maintenance timing out, or a failed upgrade becoming due again. Then it tells clients when the
/// latest releases changed and starts the automatic Daemon upgrades that are due.
pub fn spawn_watch(state: AppState) {
    let mut files = crate::releases::ReleaseFiles::watch(&state.config.release_dir);
    let mut mirror = state.release_mirror.watch();
    let mut changes = state.hub.watch_versions();
    tokio::spawn(async move {
        let mut announced = None;
        loop {
            // Both clocks at once, so the work below does not push the deadlines back.
            let now = crate::hub::unix_time();
            let started = tokio::time::Instant::now();
            let daemon = offered_release(&state, ReleaseProduct::Daemon).await;
            let android = offered_release(&state, ReleaseProduct::Android).await;
            let latest = (
                daemon
                    .as_ref()
                    .filter(|release| counts(release, ReleaseProduct::Daemon, now))
                    .and_then(|release| release.version.clone()),
                android
                    .as_ref()
                    .filter(|release| counts(release, ReleaseProduct::Android, now))
                    .and_then(|release| release.version.clone()),
            );
            if announced
                .as_ref()
                .is_some_and(|announced| *announced != latest)
            {
                state.hub.versions_changed(None);
            }
            // Expires running operations that stopped reporting progress.
            let maintenance = state.hub.daemon_maintenance().await;
            let automatic = latest
                .0
                .as_deref()
                .filter(|_| state.config.daemon_auto_update);
            if automatic.is_some() {
                crate::daemon_maintenance::upgrade_outdated(&state.hub, automatic, now).await;
            }
            let lapses = [
                daemon
                    .as_ref()
                    .and_then(|release| next_freshness_change(release, now)),
                android
                    .as_ref()
                    .and_then(|release| next_freshness_change(release, now)),
                state.hub.next_maintenance_timeout(now).await,
                automatic.and_then(|latest| {
                    crate::daemon_maintenance::next_retry(&maintenance, latest, now)
                }),
            ];
            // A time already past has been handled above, and waking for it again would spin. A
            // time too far ahead to wait for, such as a malformed check time, is no wake.
            let next = lapses
                .into_iter()
                .flatten()
                .filter(|at| *at > now)
                .filter_map(|at| started.checked_add(Duration::from_secs(at - now)))
                .chain(
                    state
                        .release_mirror
                        .fresh_until()
                        .map(tokio::time::Instant::from_std),
                )
                .min();
            announced = Some(latest);
            tokio::select! {
                () = files.changed() => {}
                result = mirror.changed() => result.expect("the mirror outlives its watch"),
                result = changes.changed() => result.expect("the Hub outlives its watch"),
                () = async {
                    match next {
                        Some(at) => tokio::time::sleep_until(at).await,
                        None => std::future::pending().await,
                    }
                } => {}
            }
        }
    });
}

/// The newest Daemon release this Server offers.
pub(crate) async fn latest_daemon_release(state: &AppState) -> Option<ReleaseVersion> {
    latest_release_at(state, ReleaseProduct::Daemon, crate::hub::unix_time()).await
}

/// The newest release of `product` among the downloads this Server offers: what the release
/// collector beside its files found, or on a Server that keeps none, what the list of the Server
/// `STOA_RELEASES_URL` names offers.
async fn latest_release_at(
    state: &AppState,
    product: ReleaseProduct,
    now: u64,
) -> Option<ReleaseVersion> {
    offered_release(state, product)
        .await
        .filter(|release| counts(release, product, now))
}

/// The release of `product` the collector or the mirrored list names, whether or not it counts.
async fn offered_release(state: &AppState, product: ReleaseProduct) -> Option<ReleaseVersion> {
    if crate::releases::keeps_files(state).await {
        let name = match product {
            ReleaseProduct::Daemon => "daemon.json",
            ReleaseProduct::Android => "android.json",
            ReleaseProduct::Desktop => unreachable!("Desktop versions come from its downloads"),
        };
        read_small::<ReleaseVersion>(&state.config.release_dir.join(name)).await
    } else {
        state.release_mirror.latest(product)
    }
}

/// Whether `release` is the latest release of `product` at `now`.
fn counts(release: &ReleaseVersion, product: ReleaseProduct, now: u64) -> bool {
    fresh_release(release, now)
        && release
            .version
            .as_ref()
            .is_some_and(|version| crate::releases::supports_current_protocol(product, version))
}

/// When whether `release` counts changes on its own, if it ever does after `now`: a check
/// stamped ahead of this Server's clock starts counting at its time, and a release stops
/// counting five minutes after it was checked.
fn next_freshness_change(release: &ReleaseVersion, now: u64) -> Option<u64> {
    [
        Some(release.checked_at),
        release.checked_at.checked_add(FRESH_SECONDS + 1),
    ]
    .into_iter()
    .flatten()
    .find(|at| *at > now)
}

async fn daemon_activity(
    pool: &sqlx::SqlitePool,
    daemon_ids: &std::collections::HashSet<DaemonId>,
    active: &[PaneId],
) -> crate::AppResult<HashMap<DaemonId, DaemonActivity>> {
    let counts = sqlx::query_as::<_, (String, u32, u32)>(
        "SELECT w.daemon_id,
             COUNT(*) FILTER (WHERE json_extract(p.structure_json, '$.type') = 'terminal'),
             COUNT(*) FILTER (WHERE p.id IN (SELECT value FROM json_each(?2))
                              AND json_extract(p.structure_json, '$.type') = 'rootAgent')
         FROM workspaces w JOIN tabs t ON t.workspace_id = w.id JOIN panes p ON p.tab_id = t.id
         WHERE w.daemon_id IN (SELECT value FROM json_each(?1))
         GROUP BY w.daemon_id",
    )
    .bind(serde_json::to_string(daemon_ids).expect("Daemon ids serialize"))
    .bind(serde_json::to_string(active).expect("Pane ids serialize"))
    .fetch_all(pool)
    .await?;
    let mut result = HashMap::with_capacity(counts.len());
    for (id, terminals, active_agents) in counts {
        let id = id
            .parse()
            .map_err(|error| crate::AppError::internal(format!("stored daemon id: {error}")))?;
        result.insert(
            id,
            DaemonActivity {
                terminals,
                active_agents,
            },
        );
    }
    Ok(result)
}

pub(crate) async fn read_small<T: serde::de::DeserializeOwned>(path: &Path) -> Option<T> {
    read_limited(path, 16 * 1024).await
}

/// A JSON file of at most `limit` bytes; anything larger or malformed is no file.
pub(crate) async fn read_limited<T: serde::de::DeserializeOwned>(
    path: &Path,
    limit: u64,
) -> Option<T> {
    use tokio::io::AsyncReadExt;
    let mut bytes = Vec::new();
    tokio::fs::File::open(path)
        .await
        .ok()?
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .await
        .ok()?;
    if bytes.len() as u64 > limit {
        return None;
    }
    serde_json::from_slice(&bytes).ok()
}

/// Seconds a release counts after the collector last checked it.
const FRESH_SECONDS: u64 = 300;

fn fresh_release(release: &ReleaseVersion, now: u64) -> bool {
    release.checked_at <= now
        && now - release.checked_at <= FRESH_SECONDS
        && release
            .version
            .as_deref()
            .is_some_and(|value| semver::Version::parse(value).is_ok())
}

pub(crate) fn update_status(current: Option<&str>, latest: Option<&str>) -> DaemonUpdateState {
    let (Some(current), Some(latest)) = (current, latest) else {
        return DaemonUpdateState::Unknown;
    };
    let (Ok(current), Ok(latest)) = (
        semver::Version::parse(current),
        semver::Version::parse(latest),
    ) else {
        return DaemonUpdateState::Unknown;
    };
    if current < latest {
        DaemonUpdateState::Available
    } else if current == latest {
        DaemonUpdateState::Current
    } else {
        DaemonUpdateState::Ahead
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use stoa_protocol::DaemonConnectionStatus;

    #[tokio::test]
    async fn superseded_connections_cannot_replace_live_version() {
        let (_pool, hub) = crate::tests::harness::hub().await;
        let id = DaemonId::new();
        let (first, _, _) = hub
            .register_daemon_control(
                id,
                uuid::Uuid::now_v7(),
                None,
                DaemonConnectionStatus::Online,
            )
            .await;
        let (second, _, _) = hub
            .register_daemon_control(
                id,
                uuid::Uuid::now_v7(),
                None,
                DaemonConnectionStatus::Online,
            )
            .await;
        hub.set_daemon_version(id, second, "0.2.0".into()).await;
        hub.set_daemon_version(id, first, "0.1.0".into()).await;
        assert_eq!(
            hub.daemon_runtime_info().await[&id].version.as_deref(),
            Some("0.2.0")
        );
        let host = |generation| stoa_protocol::DaemonHostVersion {
            kind: stoa_protocol::DaemonHostKind::Agent,
            version: None,
            generation: Some(generation),
            target_generation: 2,
            compatible_generation: None,
            update: stoa_protocol::DaemonHostUpdate::Automatic,
            waiting: None,
        };
        hub.set_daemon_hosts(id, second, vec![host(1)]).await;
        hub.set_daemon_hosts(id, first, vec![host(0)]).await;
        assert_eq!(hub.daemon_runtime_info().await[&id].hosts, vec![host(1)]);
        hub.unregister_daemon_control(id, first).await;
        assert!(hub.daemon_runtime_info().await.contains_key(&id));
        hub.unregister_daemon_control(id, second).await;
        let runtime = hub.daemon_runtime_info().await;
        assert_eq!(runtime[&id].version.as_deref(), Some("0.2.0"));
        assert_eq!(runtime[&id].status, DaemonConnectionStatus::Reconnecting);
    }
    #[tokio::test]
    async fn activity_counts_only_allowed_terminals_and_active_root_agents() {
        use crate::tests::harness::{add_host, add_workspace, agent_pane};
        let (pool, _, id, agent) = agent_pane().await;
        let (_, _, terminal) = add_workspace(&pool, id, "Shell").await;
        let other = add_host(&pool).await;
        let (_, _, foreign) = add_workspace(&pool, other, "Elsewhere").await;
        let allowed = [id].into();
        let counts = daemon_activity(&pool, &allowed, &[agent, terminal, foreign])
            .await
            .unwrap();
        assert_eq!(counts.len(), 1);
        assert_eq!(
            counts[&id],
            DaemonActivity {
                terminals: 1,
                active_agents: 1
            }
        );
        assert_eq!(
            daemon_activity(&pool, &allowed, &[]).await.unwrap()[&id].active_agents,
            0
        );
    }
    #[test]
    fn updates_compare_versions_with_the_latest_release() {
        assert_eq!(
            update_status(Some("0.1.0"), Some("0.2.0")),
            DaemonUpdateState::Available
        );
        assert_eq!(
            update_status(Some("0.2.0"), Some("0.1.0")),
            DaemonUpdateState::Ahead
        );
        assert_eq!(
            update_status(Some("0.2.0"), None),
            DaemonUpdateState::Unknown
        );
        assert_eq!(
            update_status(Some("invalid"), Some("0.2.0")),
            DaemonUpdateState::Unknown
        );
        // A prerelease of a version comes after the release before it and before its own.
        assert_eq!(
            update_status(Some("0.2.1-alpha.1"), Some("0.2.1")),
            DaemonUpdateState::Available
        );
        assert_eq!(
            update_status(Some("0.2.1-alpha.9"), Some("0.2.1-alpha.10")),
            DaemonUpdateState::Available
        );
        assert_eq!(
            update_status(Some("0.2.1-alpha.1"), Some("0.2.0")),
            DaemonUpdateState::Ahead
        );
        assert_eq!(
            update_status(Some("0.2.1-alpha.1"), Some("0.2.1-alpha.1")),
            DaemonUpdateState::Current
        );
    }
    #[test]
    fn stale_or_missing_release_never_claims_latest() {
        let release = ReleaseVersion {
            version: Some("0.2.0".into()),
            checked_at: 100,
        };
        assert!(fresh_release(&release, 400));
        assert!(!fresh_release(&release, 401));
        assert!(!fresh_release(&release, 99));
        assert!(!fresh_release(
            &ReleaseVersion {
                version: None,
                checked_at: 100
            },
            100
        ));
    }

    #[tokio::test]
    async fn a_published_release_is_announced_and_upgrades_ready_daemons_without_a_clock() {
        check_release(true).await;
        check_release(false).await;
    }

    async fn check_release(daemon_auto_update: bool) {
        use stoa_protocol::{DaemonMaintenanceAction, DaemonServerMessage, ServerMessage};
        let dir = std::env::temp_dir().join(format!("stoa-versions-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("downloads.json"),
            serde_json::json!({"checkedAt": 1, "downloads": []}).to_string(),
        )
        .unwrap();
        let pool = crate::tests::harness::database().await;
        let daemon_id = crate::tests::harness::add_host(&pool).await;
        let state = AppState::new(
            pool,
            crate::config::ValidatedConfig {
                release_dir: dir.clone(),
                daemon_auto_update,
                ..crate::tests::harness::config()
            },
        );
        let mut messages = state.hub.subscribe();
        spawn_watch(state.clone());
        let (registration, mut commands, _) = state
            .hub
            .register_daemon_control(
                daemon_id,
                uuid::Uuid::now_v7(),
                None,
                DaemonConnectionStatus::Online,
            )
            .await;
        state
            .hub
            .set_daemon_version(daemon_id, registration, "0.2.396".into())
            .await;
        // With no release published, the ready Daemon is left alone.
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        assert!(commands.try_recv().is_err());

        std::fs::write(
            dir.join("daemon.json"),
            serde_json::json!({"version": "0.2.398", "checkedAt": crate::hub::unix_time()})
                .to_string(),
        )
        .unwrap();
        if daemon_auto_update {
            let started = tokio::time::timeout(std::time::Duration::from_secs(5), commands.recv())
                .await
                .expect("the release starts the upgrade at once");
            assert!(matches!(
                started,
                Some(DaemonServerMessage::StartMaintenance {
                    action: DaemonMaintenanceAction::Upgrade,
                    target_version: Some(target),
                    ..
                }) if target == "0.2.398"
            ));
        } else {
            assert!(
                tokio::time::timeout(std::time::Duration::from_millis(500), commands.recv())
                    .await
                    .is_err()
            );
        }
        let mut announced = false;
        while let Ok(message) = messages.try_recv() {
            announced |= matches!(message, ServerMessage::VersionsChanged { daemon_id: None });
        }
        assert!(announced, "clients hear of the release");
        std::fs::remove_dir_all(dir).unwrap();
    }
}
