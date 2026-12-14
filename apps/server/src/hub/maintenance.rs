//! Daemon maintenance (upgrade and restarts): each Daemon's operation, its progress and its
//! durable record.
use super::*;
use crate::{AppError, AppResult};
use stoa_protocol::{MaintenanceErrorCode, MaintenancePhase, Sealed};

#[derive(Clone, Debug)]
pub struct DaemonMaintenanceRecord {
    pub operation_id: Uuid,
    pub action: DaemonMaintenanceAction,
    pub state: DaemonMaintenanceState,
    pub phase: String,
    pub detail: Option<Sealed>,
    pub error_code: Option<MaintenanceErrorCode>,
    pub(crate) progress_report_id: Option<Uuid>,
    pub target_version: Option<String>,
    pub started_at: u64,
    pub updated_at: u64,
    pub(crate) started_runtime_id: Uuid,
}

impl DaemonMaintenanceRecord {
    /// The operation as clients see it, without the runtime that started it.
    pub fn view<S>(&self, detail: Option<S>) -> stoa_protocol::DaemonMaintenance<S> {
        stoa_protocol::DaemonMaintenance {
            operation_id: self.operation_id,
            action: self.action,
            state: self.state,
            phase: self.phase.clone(),
            detail,
            summary: self.summary(),
            error_code: self.error_code,
            target_version: self.target_version.clone(),
            started_at: self.started_at,
            updated_at: self.updated_at,
        }
    }
    fn summary(&self) -> String {
        match self.phase.as_str() {
            "requested" => stoa_text::text!("server.maintenance.summary.requested"),
            "building" => stoa_text::text!("server.maintenance.summary.building"),
            "restarting" => match self.action {
                DaemonMaintenanceAction::RestartDaemon => {
                    stoa_text::text!("server.maintenance.summary.restartDaemon")
                }
                DaemonMaintenanceAction::RestartAllHosts => {
                    stoa_text::text!("server.maintenance.summary.restartAllHosts")
                }
                DaemonMaintenanceAction::RestartAgentHosts => {
                    stoa_text::text!("server.maintenance.summary.restartAgentHosts")
                }
                DaemonMaintenanceAction::RestartTerminalHost => {
                    stoa_text::text!("server.maintenance.summary.restartTerminalHost")
                }
                DaemonMaintenanceAction::Upgrade => {
                    stoa_text::text!("server.maintenance.summary.upgrade")
                }
            },
            "applying" => stoa_text::text!("server.maintenance.summary.applying"),
            "busy" => stoa_text::text!("server.maintenance.busy"),
            "failed" => stoa_text::text!("server.maintenance.summary.failed"),
            "complete" => stoa_text::text!("server.maintenance.summary.complete"),
            "reconnecting" => stoa_text::text!("server.maintenance.summary.reconnecting"),
            "versionMismatch" => stoa_text::text!("server.maintenance.summary.versionMismatch"),
            "timedOut" => stoa_text::text!("server.maintenance.summary.timedOut"),
            _ => String::new(),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum StartDaemonMaintenanceError {
    Offline,
    Busy,
    Persistence(String),
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ForceMoveAgentPaneError {
    Offline,
    Busy,
    TimedOut,
    Failed(Uuid, stoa_protocol::HostControlFailure),
}

impl Hub {
    /// Every Host's maintenance operation, after expiring those that stopped reporting progress.
    pub async fn daemon_maintenance(&self) -> HashMap<DaemonId, DaemonMaintenanceRecord> {
        // A request can be canceled once an expiry is stored; clients must still hear of it.
        let hub = self.clone();
        tokio::spawn(async move { hub.expire_maintenance().await })
            .await
            .expect("expiring maintenance")
    }

    async fn expire_maintenance(&self) -> HashMap<DaemonId, DaemonMaintenanceRecord> {
        self.refresh_durable_maintenance().await;
        let now = unix_time();
        let mut operations = self.daemon_maintenance.write().await;
        let mut expired = Vec::new();
        for (daemon_id, operation) in operations.iter_mut() {
            let previous = operation.state;
            expire_stale_maintenance(operation, now);
            if operation.state != previous {
                // Unstored, the operation reads as running again from SQLite: announcing it
                // would only repeat.
                match self.persist_maintenance(operation).await {
                    Ok(()) => expired.push(*daemon_id),
                    Err(error) => {
                        tracing::error!(%error, daemon_id = ?operation.operation_id, "Expired maintenance state could not be persisted")
                    }
                }
            }
        }
        let operations = operations.clone();
        for daemon_id in expired {
            self.versions_changed(Some(daemon_id));
        }
        operations
    }

    /// When the next running operation times out after `now`, unless it reports progress first.
    pub(crate) async fn next_maintenance_timeout(&self, now: u64) -> Option<u64> {
        self.daemon_maintenance
            .read()
            .await
            .values()
            .filter(|operation| operation.state == DaemonMaintenanceState::Running)
            .filter_map(|operation| {
                operation
                    .updated_at
                    .checked_add(maintenance_timeout(operation.action) + 1)
            })
            .filter(|at| *at > now)
            .min()
    }

    pub async fn start_daemon_maintenance(
        &self,
        daemon_id: DaemonId,
        operation_id: Uuid,
        action: DaemonMaintenanceAction,
        target_version: Option<String>,
    ) -> Result<DaemonMaintenanceRecord, StartDaemonMaintenanceError> {
        let (runtime_id, sender) = {
            let controls = self.daemon_controls.read().await;
            let control = controls
                .get(&daemon_id)
                .ok_or(StartDaemonMaintenanceError::Offline)?;
            if !control.ready {
                return Err(StartDaemonMaintenanceError::Offline);
            }
            (control.runtime_id, control.sender.clone())
        };
        self.refresh_durable_maintenance().await;
        let now = unix_time();
        let record = DaemonMaintenanceRecord {
            operation_id,
            action,
            state: DaemonMaintenanceState::Running,
            phase: "requested".into(),
            detail: None,
            error_code: None,
            progress_report_id: None,
            target_version: target_version.clone(),
            started_at: now,
            updated_at: now,
            started_runtime_id: runtime_id,
        };
        {
            let mut operations = self.daemon_maintenance.write().await;
            if let Some(current) = operations.get_mut(&daemon_id) {
                expire_stale_maintenance(current, now);
                if current.state == DaemonMaintenanceState::Running {
                    return Err(StartDaemonMaintenanceError::Busy);
                }
            }
            operations.insert(daemon_id, record.clone());
        }
        if let Err(error) = self
            .persist_maintenance_for_daemon(daemon_id, &record, true)
            .await
        {
            self.daemon_maintenance.write().await.remove(&daemon_id);
            tracing::error!(%error, %daemon_id, "Daemon maintenance could not be persisted");
            return Err(StartDaemonMaintenanceError::Persistence(error.to_string()));
        }
        if sender
            .try_send(DaemonServerMessage::StartMaintenance {
                operation_id,
                action,
                target_version,
            })
            .is_err()
        {
            self.daemon_maintenance.write().await.remove(&daemon_id);
            let _ = sqlx::query("DELETE FROM daemon_maintenance_operations WHERE daemon_id = ?")
                .bind(daemon_id.to_string())
                .execute(&self.pool)
                .await;
            return Err(StartDaemonMaintenanceError::Offline);
        }
        self.versions_changed(Some(daemon_id));
        Ok(record)
    }

    #[expect(clippy::too_many_arguments)]
    pub(crate) async fn update_daemon_maintenance(
        &self,
        daemon_id: DaemonId,
        registration: Uuid,
        operation_id: Uuid,
        action: DaemonMaintenanceAction,
        state: DaemonMaintenanceState,
        phase: MaintenancePhase,
        error_code: Option<MaintenanceErrorCode>,
        detail: Option<Sealed>,
        report_id: Option<Uuid>,
    ) -> AppResult<()> {
        self.refresh_durable_maintenance().await;
        let current_registration = self
            .daemon_controls
            .read()
            .await
            .get(&daemon_id)
            .map(|control| control.registration);
        if current_registration != Some(registration) {
            return Ok(());
        }
        let mut operations = self.daemon_maintenance.write().await;
        if let Some(current) = operations.get_mut(&daemon_id)
            && current.operation_id == operation_id
            && current.action == action
            && current.state == DaemonMaintenanceState::Running
            && (report_id.is_none() || current.progress_report_id != report_id)
        {
            let mut next = current.clone();
            next.state = state;
            next.phase = crate::sql_text::text(phase);
            next.error_code = error_code;
            next.progress_report_id = report_id;
            next.detail = detail;
            next.updated_at = unix_time();
            self.persist_maintenance(&next).await?;
            *current = next;
            drop(operations);
            self.versions_changed(Some(daemon_id));
        }
        Ok(())
    }

    /// A ready runtime other than the one that started the running operation ends it: it succeeds
    /// when no version was asked for or the Daemon now runs it, and fails otherwise. Call after
    /// `refresh_durable_maintenance`.
    pub(super) async fn finish_maintenance(
        &self,
        daemon_id: DaemonId,
        runtime_id: Uuid,
        version: Option<&str>,
    ) {
        let now = unix_time();
        if let Some(operation) = self.daemon_maintenance.write().await.get_mut(&daemon_id)
            && operation.started_runtime_id != runtime_id
            && operation.state == DaemonMaintenanceState::Running
        {
            let version_matches = operation
                .target_version
                .as_ref()
                .is_none_or(|target| version == Some(target.as_str()));
            operation.updated_at = now;
            if version_matches {
                operation.state = DaemonMaintenanceState::Succeeded;
                operation.phase = "complete".into();
                operation.detail = None;
                operation.error_code = None;
            } else {
                operation.state = DaemonMaintenanceState::Failed;
                operation.phase = "versionMismatch".into();
                operation.detail = None;
                operation.error_code = Some(MaintenanceErrorCode::MaintenanceFailed);
            }
            if let Err(error) = self.persist_maintenance(operation).await {
                tracing::error!(%error, %daemon_id, "Daemon maintenance completion could not be persisted");
            }
        } else {
            return;
        }
        self.versions_changed(Some(daemon_id));
    }

    /// The runtime that started the running operation disconnected: the operation now waits for
    /// the Daemon to reconnect. Call after `refresh_durable_maintenance`.
    pub(super) async fn await_maintenance_reconnect(&self, daemon_id: DaemonId, runtime_id: Uuid) {
        if let Some(operation) = self.daemon_maintenance.write().await.get_mut(&daemon_id)
            && operation.started_runtime_id == runtime_id
            && operation.state == DaemonMaintenanceState::Running
        {
            operation.phase = "reconnecting".into();
            operation.detail = None;
            operation.error_code = None;
            operation.updated_at = unix_time();
            if let Err(error) = self.persist_maintenance(operation).await {
                tracing::error!(%error, %daemon_id, "Daemon maintenance reconnect state could not be persisted");
            }
        } else {
            return;
        }
        self.versions_changed(Some(daemon_id));
    }

    pub(super) async fn refresh_durable_maintenance(&self) {
        let rows = match sqlx::query(
            "SELECT daemon_id, operation_id, action, state, phase, detail, error_code, progress_report_id, target_version,
                    started_runtime_id, started_at, updated_at
             FROM daemon_maintenance_operations",
        )
        .fetch_all(&self.pool)
        .await
        {
            Ok(rows) => rows,
            Err(error) => {
                tracing::error!(%error, "Durable Daemon maintenance could not be loaded");
                return;
            }
        };
        let mut durable = HashMap::new();
        for row in rows {
            let parsed = (|| {
                Some((
                    row.try_get::<String, _>("daemon_id").ok()?.parse().ok()?,
                    DaemonMaintenanceRecord {
                        operation_id: row
                            .try_get::<String, _>("operation_id")
                            .ok()?
                            .parse()
                            .ok()?,
                        action: crate::sql_text::parse(&row.try_get::<String, _>("action").ok()?)?,
                        state: crate::sql_text::parse(&row.try_get::<String, _>("state").ok()?)?,
                        phase: row.try_get("phase").ok()?,
                        detail: row
                            .try_get::<Option<String>, _>("detail")
                            .ok()?
                            .map(Sealed::try_from)
                            .transpose()
                            .ok()?,
                        error_code: row
                            .try_get::<Option<String>, _>("error_code")
                            .ok()?
                            .and_then(|code| crate::sql_text::parse(&code)),
                        progress_report_id: row
                            .try_get::<Option<String>, _>("progress_report_id")
                            .ok()?
                            .map(|value| value.parse())
                            .transpose()
                            .ok()?,
                        target_version: row.try_get("target_version").ok()?,
                        started_runtime_id: row
                            .try_get::<String, _>("started_runtime_id")
                            .ok()?
                            .parse()
                            .ok()?,
                        started_at: u64::try_from(row.try_get::<i64, _>("started_at").ok()?)
                            .ok()?,
                        updated_at: u64::try_from(row.try_get::<i64, _>("updated_at").ok()?)
                            .ok()?,
                    },
                ))
            })();
            if let Some((daemon_id, record)) = parsed {
                durable.insert(daemon_id, record);
            }
        }
        *self.daemon_maintenance.write().await = durable;
    }

    /// Persists the operation, trying again while another writer holds the database past its busy
    /// timeout. An outcome that is never stored stays Running and holds back the Daemon's next
    /// automatic upgrade until it times out an hour later.
    async fn persist_maintenance(&self, operation: &DaemonMaintenanceRecord) -> AppResult<()> {
        let mut delays = PERSIST_RETRY_DELAYS.iter();
        loop {
            match self.persist_maintenance_once(operation).await {
                Err(AppError::Database(error)) if database_busy(&error) => match delays.next() {
                    Some(delay) => {
                        tracing::warn!(%error, "Daemon maintenance waits to be persisted");
                        tokio::time::sleep(*delay).await;
                    }
                    None => return Err(error.into()),
                },
                result => return result,
            }
        }
    }

    async fn persist_maintenance_once(&self, operation: &DaemonMaintenanceRecord) -> AppResult<()> {
        let daemon_id = sqlx::query_scalar::<_, String>(
            "SELECT daemon_id FROM daemon_maintenance_operations WHERE operation_id = ?",
        )
        .bind(operation.operation_id.to_string())
        .fetch_one(&self.pool)
        .await?;
        let daemon_id = daemon_id
            .parse()
            .map_err(|error| sqlx::Error::Decode(Box::new(error)))?;
        self.persist_maintenance_for_daemon(daemon_id, operation, false)
            .await
    }

    /// Force-moves a single Agent Pane onto the Daemon's current Agent Host slot.
    pub async fn force_move_agent_pane(
        &self,
        daemon: DaemonId,
        pane_id: PaneId,
    ) -> Result<(), ForceMoveAgentPaneError> {
        let Some(connection) = self.ready_daemon(daemon).await else {
            return Err(ForceMoveAgentPaneError::Offline);
        };
        let request_id = Uuid::now_v7();
        let result = connection
            .request(
                &self.force_move_agent_pane_results,
                request_id,
                |waiting| waiting.len() < 16,
                std::time::Duration::from_secs(60),
                DaemonServerMessage::ForceMoveAgentPane {
                    request_id,
                    pane_id,
                },
            )
            .await;
        match result {
            Ok(Ok(())) => Ok(()),
            Ok(Err(failure)) => Err(ForceMoveAgentPaneError::Failed(request_id, failure)),
            Err(RequestFailure::Busy) => Err(ForceMoveAgentPaneError::Busy),
            Err(RequestFailure::Disconnected) => Err(ForceMoveAgentPaneError::Offline),
            Err(RequestFailure::TimedOut) => Err(ForceMoveAgentPaneError::TimedOut),
        }
    }

    pub async fn resolve_force_move_agent_pane(
        &self,
        daemon: DaemonId,
        request_id: Uuid,
        result: Result<(), stoa_protocol::HostControlFailure>,
    ) {
        answer_request(
            &self.force_move_agent_pane_results,
            daemon,
            request_id,
            result,
        )
        .await;
    }

    async fn persist_maintenance_for_daemon(
        &self,
        daemon_id: DaemonId,
        operation: &DaemonMaintenanceRecord,
        starting: bool,
    ) -> AppResult<()> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        if let Some(detail) = &operation.detail {
            let (generation, purpose, _) = detail.parts();
            if purpose != "maintenance.detail" {
                return Err(AppError::invalid("invalid maintenance detail purpose"));
            }
            crate::host_keys::require_active_generation(&mut tx, daemon_id, generation).await?;
        }
        sqlx::query(
            "INSERT INTO daemon_maintenance_operations(
                daemon_id, operation_id, action, state, phase, detail, error_code, progress_report_id, target_version,
                started_runtime_id, started_at, updated_at
             ) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12
             WHERE ?13 OR EXISTS (SELECT 1 FROM daemon_maintenance_operations
                 WHERE daemon_id = ?1 AND operation_id = ?2)
             ON CONFLICT(daemon_id) DO UPDATE SET
                operation_id = excluded.operation_id,
                action = excluded.action,
                state = excluded.state,
                phase = excluded.phase,
                detail = excluded.detail,
                error_code = excluded.error_code,
                progress_report_id = excluded.progress_report_id,
                target_version = excluded.target_version,
                started_runtime_id = excluded.started_runtime_id,
                started_at = excluded.started_at,
                updated_at = excluded.updated_at",
        )
        .bind(daemon_id.to_string())
        .bind(operation.operation_id.to_string())
        .bind(crate::sql_text::text(operation.action))
        .bind(crate::sql_text::text(operation.state))
        .bind(&operation.phase)
        .bind(operation.detail.as_ref().map(Sealed::as_str))
        .bind(operation.error_code.map(crate::sql_text::text))
        .bind(operation.progress_report_id.map(|id| id.to_string()))
        .bind(&operation.target_version)
        .bind(operation.started_runtime_id.to_string())
        .bind(i64::try_from(operation.started_at).unwrap_or(i64::MAX))
        .bind(i64::try_from(operation.updated_at).unwrap_or(i64::MAX))
        .bind(starting)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }
}

/// How long to wait before each further attempt to persist an operation while the database is
/// busy; each attempt itself already waits out the pool's busy timeout.
const PERSIST_RETRY_DELAYS: [std::time::Duration; 3] = [
    std::time::Duration::from_millis(250),
    std::time::Duration::from_secs(1),
    std::time::Duration::from_secs(2),
];

/// SQLite's `SQLITE_BUSY` or `SQLITE_LOCKED`, or one of their extended codes: another
/// connection holds the lock.
fn database_busy(error: &sqlx::Error) -> bool {
    let sqlx::Error::Database(database) = error else {
        return false;
    };
    database
        .code()
        .and_then(|code| code.parse::<u32>().ok())
        .is_some_and(|code| matches!(code & 0xff, 5 | 6))
}

/// Seconds a running operation of `action` may go without progress.
fn maintenance_timeout(action: DaemonMaintenanceAction) -> u64 {
    match action {
        DaemonMaintenanceAction::Upgrade => 60 * 60,
        DaemonMaintenanceAction::RestartDaemon
        | DaemonMaintenanceAction::RestartAllHosts
        | DaemonMaintenanceAction::RestartAgentHosts
        | DaemonMaintenanceAction::RestartTerminalHost => 5 * 60,
    }
}

fn expire_stale_maintenance(operation: &mut DaemonMaintenanceRecord, now: u64) {
    if operation.state == DaemonMaintenanceState::Running
        && now.saturating_sub(operation.updated_at) > maintenance_timeout(operation.action)
    {
        operation.state = DaemonMaintenanceState::Failed;
        operation.phase = "timedOut".into();
        operation.detail = None;
        operation.error_code = Some(MaintenanceErrorCode::MaintenanceFailed);
        operation.updated_at = now;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::harness::agent_pane;

    #[tokio::test]
    async fn maintenance_detail_survives_restart_and_blocks_key_retirement_until_resealed() {
        use crate::tests::harness::{self, ORIGIN};
        use axum::{
            body::Body,
            http::{Request, StatusCode, header},
        };
        use tower::ServiceExt;

        fn detail(g: u32) -> Sealed {
            format!("e1.{g}.maintenance.detail.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
                .try_into()
                .unwrap()
        }

        let pool = harness::database().await;
        let daemon = harness::add_host_with_credential(&pool, "maintenance-fixture").await;
        let host = daemon.to_string();
        sqlx::query(
            "INSERT INTO host_key_generations
            (daemon_id,generation,state,removal_revision,previous_active,commitment,signature)
            VALUES (?,1,'active',0,0,'commitment','signature')",
        )
        .bind(&host)
        .execute(&pool)
        .await
        .unwrap();
        let state = crate::AppState::new(pool.clone(), harness::config());
        let (registration, _commands, _) = state
            .hub
            .register_daemon_control(daemon, Uuid::now_v7(), None, DaemonConnectionStatus::Online)
            .await;
        let operation_id = Uuid::now_v7();
        state
            .hub
            .start_daemon_maintenance(daemon, operation_id, DaemonMaintenanceAction::Upgrade, None)
            .await
            .unwrap();
        state
            .hub
            .update_daemon_maintenance(
                daemon,
                registration,
                operation_id,
                DaemonMaintenanceAction::Upgrade,
                DaemonMaintenanceState::Failed,
                MaintenancePhase::Failed,
                Some(MaintenanceErrorCode::MaintenanceFailed),
                Some(detail(1)),
                Some(Uuid::now_v7()),
            )
            .await
            .unwrap();
        let persisted = Hub::new(pool.clone()).daemon_maintenance().await[&daemon].clone();
        assert_eq!(persisted.detail, Some(detail(1)));
        assert_eq!(
            persisted.error_code,
            Some(MaintenanceErrorCode::MaintenanceFailed)
        );

        let mut tx = pool.begin().await.unwrap();
        sqlx::query("UPDATE host_key_generations SET state = 'retiring' WHERE daemon_id = ?")
            .bind(&host)
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO host_key_generations
            (daemon_id,generation,state,removal_revision,previous_active,commitment,signature)
            VALUES (?,2,'active',0,1,'commitment','signature')",
        )
        .bind(&host)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();

        let app = crate::router(state);
        let retire = || {
            app.clone().oneshot(
                Request::post(format!("/api/daemons/{daemon}/key-generations/1/retire"))
                    .header(header::AUTHORIZATION, "Bearer maintenance-fixture")
                    .body(Body::empty())
                    .unwrap(),
            )
        };
        assert_eq!(retire().await.unwrap().status(), StatusCode::CONFLICT);
        let page = app
            .clone()
            .oneshot(
                Request::get(format!("/api/daemons/{daemon}/sealed?generation=1"))
                    .header(header::AUTHORIZATION, "Bearer maintenance-fixture")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let mut page: Vec<stoa_protocol::HostSealedRecord> = harness::response_json(page).await;
        assert_eq!(page.len(), 1);
        let record = page.pop().unwrap();
        assert_eq!(record.sealed, detail(1));
        let replacement = stoa_protocol::HostSealedUpdate {
            address: record.address,
            previous: record.sealed,
            sealed: detail(2),
            tag: None,
        };
        let replace = || {
            let mut request = harness::post_json(
                &format!("/api/daemons/{daemon}/sealed"),
                &[&replacement],
                Some(ORIGIN),
                None,
            );
            request.headers_mut().insert(
                header::AUTHORIZATION,
                "Bearer maintenance-fixture".parse().unwrap(),
            );
            app.clone().oneshot(request)
        };
        assert_eq!(replace().await.unwrap().status(), StatusCode::NO_CONTENT);
        assert_eq!(replace().await.unwrap().status(), StatusCode::NO_CONTENT);
        assert_eq!(retire().await.unwrap().status(), StatusCode::NO_CONTENT);
        let persisted = Hub::new(pool).daemon_maintenance().await[&daemon].clone();
        assert_eq!(persisted.detail, Some(detail(2)));
        assert_eq!(persisted.operation_id, operation_id);
        assert_eq!(
            persisted.error_code,
            Some(MaintenanceErrorCode::MaintenanceFailed)
        );
    }

    /// An upgrade's outcome waits out a writer that holds the database past the busy timeout,
    /// instead of staying Running and holding back the Daemon's next upgrade for an hour.
    #[tokio::test]
    async fn an_upgrade_outcome_waits_out_a_busy_database() {
        use sqlx::{
            Connection,
            sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions},
        };
        use std::str::FromStr;
        let dir = crate::tests::harness::TempDir::new();
        let url = format!("sqlite://{}", dir.path().join("stoa.db").display());
        let options = SqliteConnectOptions::from_str(&url)
            .unwrap()
            .create_if_missing(true)
            .foreign_keys(true)
            .journal_mode(SqliteJournalMode::Wal)
            .busy_timeout(std::time::Duration::from_millis(100));
        let pool = SqlitePoolOptions::new()
            .max_connections(2)
            .connect_with(options.clone())
            .await
            .unwrap();
        sqlx::migrate!().run(&pool).await.unwrap();
        let hub = Hub::new(pool.clone());
        let daemon_id = crate::tests::harness::add_host(&pool).await;
        let (old_registration, _commands, _) = hub
            .register_daemon_control(
                daemon_id,
                Uuid::now_v7(),
                None,
                DaemonConnectionStatus::Online,
            )
            .await;
        hub.start_daemon_maintenance(
            daemon_id,
            Uuid::now_v7(),
            DaemonMaintenanceAction::Upgrade,
            Some("0.2.18".into()),
        )
        .await
        .unwrap();
        hub.unregister_daemon_control(daemon_id, old_registration)
            .await;
        let (registration, _commands, _) = hub
            .register_daemon_control(
                daemon_id,
                Uuid::now_v7(),
                None,
                DaemonConnectionStatus::Reconnecting,
            )
            .await;
        hub.set_daemon_version(daemon_id, registration, "0.2.18".into())
            .await;

        // Another writer holds the database for longer than the busy timeout.
        let mut writer = sqlx::SqliteConnection::connect_with(&options)
            .await
            .unwrap();
        sqlx::query("BEGIN IMMEDIATE")
            .execute(&mut writer)
            .await
            .unwrap();
        let release = tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(600)).await;
            sqlx::query("COMMIT").execute(&mut writer).await.unwrap();
        });
        hub.mark_daemon_ready(daemon_id, registration, 0).await;
        release.await.unwrap();

        // The stored outcome, as a restarted Server reads it.
        let stored = Hub::new(pool.clone()).daemon_maintenance().await;
        assert_eq!(stored[&daemon_id].state, DaemonMaintenanceState::Succeeded);
    }

    #[tokio::test]
    async fn maintenance_waits_for_a_ready_daemon_and_is_single_flight() {
        // The operation is persisted, so its Host must exist.
        let (pool, hub) = crate::tests::harness::hub().await;
        let daemon_id = crate::tests::harness::add_host(&pool).await;
        hub.register_daemon_control(
            daemon_id,
            Uuid::now_v7(),
            None,
            DaemonConnectionStatus::Reconnecting,
        )
        .await;
        assert_eq!(
            hub.start_daemon_maintenance(
                daemon_id,
                Uuid::now_v7(),
                DaemonMaintenanceAction::RestartDaemon,
                None,
            )
            .await
            .unwrap_err(),
            StartDaemonMaintenanceError::Offline
        );

        let (_registration, mut commands, _) = hub
            .register_daemon_control(
                daemon_id,
                Uuid::now_v7(),
                None,
                DaemonConnectionStatus::Online,
            )
            .await;
        let operation_id = Uuid::now_v7();
        hub.start_daemon_maintenance(
            daemon_id,
            operation_id,
            DaemonMaintenanceAction::RestartDaemon,
            None,
        )
        .await
        .unwrap();
        assert!(matches!(
            commands.recv().await,
            Some(DaemonServerMessage::StartMaintenance {
                operation_id: actual,
                action: DaemonMaintenanceAction::RestartDaemon,
                target_version: None,
            }) if actual == operation_id
        ));
        assert_eq!(
            hub.start_daemon_maintenance(
                daemon_id,
                Uuid::now_v7(),
                DaemonMaintenanceAction::Upgrade,
                Some("0.2.18".into()),
            )
            .await
            .unwrap_err(),
            StartDaemonMaintenanceError::Busy
        );
    }

    #[tokio::test]
    async fn maintenance_completes_only_after_a_new_ready_daemon_matches_the_target() {
        // The operation is persisted, so its Host must exist.
        let (pool, hub) = crate::tests::harness::hub().await;
        let daemon_id = crate::tests::harness::add_host(&pool).await;
        let (old_registration, _commands, _) = hub
            .register_daemon_control(
                daemon_id,
                Uuid::now_v7(),
                None,
                DaemonConnectionStatus::Online,
            )
            .await;
        let operation_id = Uuid::now_v7();
        hub.start_daemon_maintenance(
            daemon_id,
            operation_id,
            DaemonMaintenanceAction::Upgrade,
            Some("0.2.18".into()),
        )
        .await
        .unwrap();
        assert!(
            hub.unregister_daemon_control(daemon_id, old_registration)
                .await
        );
        assert_eq!(
            hub.daemon_maintenance().await[&daemon_id].phase,
            "reconnecting"
        );

        let (new_registration, _commands, _) = hub
            .register_daemon_control(
                daemon_id,
                Uuid::now_v7(),
                None,
                DaemonConnectionStatus::Reconnecting,
            )
            .await;
        hub.set_daemon_version(daemon_id, new_registration, "0.2.18".into())
            .await;
        assert!(hub.mark_daemon_ready(daemon_id, new_registration, 1).await);
        assert!(hub.online_daemons().await.contains(&daemon_id));
        assert_eq!(
            hub.daemon_maintenance().await[&daemon_id].state,
            DaemonMaintenanceState::Running
        );
        assert!(!hub.mark_daemon_ready(daemon_id, new_registration, 0).await);
        let operation = &hub.daemon_maintenance().await[&daemon_id];
        assert_eq!(operation.operation_id, operation_id);
        assert_eq!(operation.state, DaemonMaintenanceState::Succeeded);
        assert_eq!(operation.phase, "complete");
    }

    #[tokio::test]
    async fn maintenance_survives_server_restart_and_completes_for_new_runtime() {
        let (pool, hub, daemon_id, _pane_id) = agent_pane().await;
        let first_runtime = Uuid::now_v7();
        let (_, mut commands, _) = hub
            .register_daemon_control(
                daemon_id,
                first_runtime,
                None,
                DaemonConnectionStatus::Online,
            )
            .await;
        let operation_id = Uuid::now_v7();
        hub.start_daemon_maintenance(
            daemon_id,
            operation_id,
            DaemonMaintenanceAction::RestartDaemon,
            None,
        )
        .await
        .unwrap();
        assert!(matches!(
            commands.recv().await,
            Some(DaemonServerMessage::StartMaintenance { .. })
        ));

        let restarted = Hub::new(pool);
        assert_eq!(
            restarted.daemon_maintenance().await[&daemon_id].operation_id,
            operation_id
        );
        let second_runtime = Uuid::now_v7();
        let (registration, _, _) = restarted
            .register_daemon_control(
                daemon_id,
                second_runtime,
                None,
                DaemonConnectionStatus::Reconnecting,
            )
            .await;
        assert!(
            restarted
                .mark_daemon_ready(daemon_id, registration, 0)
                .await
        );
        assert_eq!(
            restarted.daemon_maintenance().await[&daemon_id].state,
            DaemonMaintenanceState::Succeeded
        );
    }

    #[tokio::test]
    async fn targeted_host_restarts_reach_the_daemon() {
        let (pool, hub, daemon_id, pane_id) = agent_pane().await;
        let (_reg, mut commands, _) = hub
            .register_daemon_control(
                daemon_id,
                Uuid::now_v7(),
                None,
                DaemonConnectionStatus::Online,
            )
            .await;
        let op = Uuid::now_v7();
        hub.start_daemon_maintenance(
            daemon_id,
            op,
            DaemonMaintenanceAction::RestartTerminalHost,
            None,
        )
        .await
        .unwrap();
        assert!(matches!(
            commands.recv().await,
            Some(DaemonServerMessage::StartMaintenance {
                operation_id,
                action: DaemonMaintenanceAction::RestartTerminalHost,
                target_version: None,
            }) if operation_id == op
        ));
        // Persisted action loads cleanly after Server restart.
        let reloaded = Hub::new(pool);
        assert_eq!(
            reloaded.daemon_maintenance().await[&daemon_id].action,
            DaemonMaintenanceAction::RestartTerminalHost
        );

        let move_hub = hub.clone();
        let move_task =
            tokio::spawn(async move { move_hub.force_move_agent_pane(daemon_id, pane_id).await });
        let request_id = match commands.recv().await {
            Some(DaemonServerMessage::ForceMoveAgentPane {
                request_id,
                pane_id: actual,
            }) => {
                assert_eq!(actual, pane_id);
                request_id
            }
            other => panic!("expected ForceMoveAgentPane, got {other:?}"),
        };
        hub.resolve_force_move_agent_pane(daemon_id, request_id, Ok(()))
            .await;
        move_task.await.unwrap().unwrap();
    }
}
