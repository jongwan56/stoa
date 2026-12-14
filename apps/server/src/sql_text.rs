//! The enums the Server stores in TEXT columns. A stored value is the variant's serde name, the
//! name the wire uses too, so the enum's serde attributes are its only source. The tests pin every
//! name and check them against the migrations' CHECK constraints.
use serde::{Serialize, de::DeserializeOwned};
use stoa_protocol::{
    AgentNotificationMode, AgentTurnState, DaemonMaintenanceAction, DaemonMaintenanceState,
};

/// A unit-variant enum stored as TEXT under its serde name.
pub(crate) trait SqlText: Copy + Serialize + DeserializeOwned {}

/// `agent_outcomes.state`, which holds only finished, failed and interrupted turns.
impl SqlText for AgentTurnState {}
/// `panes.notification_mode`
impl SqlText for AgentNotificationMode {}
/// `daemon_maintenance_operations.action`
impl SqlText for DaemonMaintenanceAction {}
/// `daemon_maintenance_operations.state`
impl SqlText for DaemonMaintenanceState {}
/// `daemon_maintenance_operations.phase` values reported by the Daemon.
impl SqlText for stoa_protocol::MaintenancePhase {}
/// `daemon_maintenance_operations.error_code`
impl SqlText for stoa_protocol::MaintenanceErrorCode {}

/// The text that stores `value`.
pub(crate) fn text<T: SqlText>(value: T) -> String {
    match serde_json::to_value(value) {
        Ok(serde_json::Value::String(text)) => text,
        _ => unreachable!("SqlText enums serialize as their variant names"),
    }
}

/// The value stored as `text`, or `None` when it names no variant.
pub(crate) fn parse<T: SqlText>(text: &str) -> Option<T> {
    T::deserialize(serde::de::value::StrDeserializer::<serde::de::value::Error>::new(text)).ok()
}

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, BTreeSet};

    use super::*;

    /// Every stored name, by an exhaustive match so a new variant must be pinned here. A stored
    /// name must never change: rows written earlier would stop loading.
    fn turn_state(value: AgentTurnState) -> &'static str {
        match value {
            AgentTurnState::Idle => "idle",
            AgentTurnState::Running => "running",
            AgentTurnState::Completed => "completed",
            AgentTurnState::Failed => "failed",
            AgentTurnState::Interrupted => "interrupted",
            AgentTurnState::Recovering => "recovering",
            AgentTurnState::Unavailable => "unavailable",
        }
    }

    fn maintenance_action(value: DaemonMaintenanceAction) -> &'static str {
        match value {
            DaemonMaintenanceAction::Upgrade => "upgrade",
            DaemonMaintenanceAction::RestartDaemon => "restartDaemon",
            DaemonMaintenanceAction::RestartAllHosts => "restartAllHosts",
            DaemonMaintenanceAction::RestartAgentHosts => "restartAgentHosts",
            DaemonMaintenanceAction::RestartTerminalHost => "restartTerminalHost",
        }
    }

    fn maintenance_state(value: DaemonMaintenanceState) -> &'static str {
        match value {
            DaemonMaintenanceState::Running => "running",
            DaemonMaintenanceState::Succeeded => "succeeded",
            DaemonMaintenanceState::Failed => "failed",
        }
    }

    fn notification_mode(value: AgentNotificationMode) -> &'static str {
        match value {
            AgentNotificationMode::All => "all",
            AgentNotificationMode::Questions => "questions",
        }
    }

    use AgentTurnState::{Completed, Failed, Idle, Interrupted, Recovering, Running, Unavailable};
    const TURN_STATES: [AgentTurnState; 7] = [
        Idle,
        Running,
        Completed,
        Failed,
        Interrupted,
        Recovering,
        Unavailable,
    ];
    /// The only turn states an Agent outcome stores.
    const OUTCOME_STATES: [AgentTurnState; 3] = [Completed, Failed, Interrupted];
    const MAINTENANCE_ACTIONS: [DaemonMaintenanceAction; 5] = [
        DaemonMaintenanceAction::Upgrade,
        DaemonMaintenanceAction::RestartDaemon,
        DaemonMaintenanceAction::RestartAllHosts,
        DaemonMaintenanceAction::RestartAgentHosts,
        DaemonMaintenanceAction::RestartTerminalHost,
    ];
    const MAINTENANCE_STATES: [DaemonMaintenanceState; 3] = [
        DaemonMaintenanceState::Running,
        DaemonMaintenanceState::Succeeded,
        DaemonMaintenanceState::Failed,
    ];
    const NOTIFICATION_MODES: [AgentNotificationMode; 2] =
        [AgentNotificationMode::All, AgentNotificationMode::Questions];

    fn round_trips<T: SqlText + PartialEq + std::fmt::Debug>(
        values: &[T],
        name: fn(T) -> &'static str,
    ) -> BTreeSet<String> {
        for value in values {
            assert_eq!(text(*value), name(*value), "{value:?}");
            assert_eq!(parse::<T>(name(*value)), Some(*value), "{value:?}");
        }
        values.iter().map(|value| name(*value).to_owned()).collect()
    }

    #[test]
    fn every_stored_name_is_pinned_and_round_trips() {
        let names = [
            round_trips(&TURN_STATES, turn_state).len(),
            round_trips(&NOTIFICATION_MODES, notification_mode).len(),
            round_trips(&MAINTENANCE_ACTIONS, maintenance_action).len(),
            round_trips(&MAINTENANCE_STATES, maintenance_state).len(),
        ];
        // The lists above hold each variant once.
        assert_eq!(names, [7, 2, 5, 3]);
        // Unknown and differently cased names load as nothing.
        assert_eq!(parse::<AgentTurnState>(""), None);
        assert_eq!(parse::<AgentNotificationMode>("off"), None);
        assert_eq!(parse::<DaemonMaintenanceAction>("restart_daemon"), None);
    }

    /// The values each `CHECK (<column> IN (...))` of the migration files allows, by table and
    /// column.
    fn migration_checks() -> BTreeMap<(String, String), BTreeSet<String>> {
        let directory = concat!(env!("CARGO_MANIFEST_DIR"), "/migrations");
        let mut files = std::fs::read_dir(directory)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| path.extension().is_some_and(|extension| extension == "sql"))
            .collect::<Vec<_>>();
        files.sort();
        assert!(!files.is_empty(), "no migrations in {directory}");
        let mut checks = BTreeMap::new();
        for file in files {
            for statement in std::fs::read_to_string(&file).unwrap().split(';') {
                let statement = statement.split_whitespace().collect::<Vec<_>>().join(" ");
                let Some(table) = ["CREATE TABLE ", "ALTER TABLE "]
                    .iter()
                    .find_map(|keyword| statement.split_once(keyword))
                    .and_then(|(_, rest)| rest.split([' ', '(']).next())
                else {
                    continue;
                };
                for check in statement.split("CHECK (").skip(1) {
                    let Some((column, rest)) = check.split_once(" IN (") else {
                        continue;
                    };
                    if !column.chars().all(|c| c.is_alphanumeric() || c == '_') {
                        continue;
                    }
                    let list = rest.split(')').next().unwrap();
                    let values = list
                        .split(',')
                        .map(|value| value.trim().trim_matches('\'').to_owned())
                        .collect();
                    checks.insert((table.to_owned(), column.to_owned()), values);
                }
            }
        }
        checks
    }

    #[test]
    fn stored_names_are_what_the_migration_checks_allow() {
        let checks = migration_checks();
        let allowed = |table: &str, column: &str| {
            checks
                .get(&(table.to_owned(), column.to_owned()))
                .unwrap_or_else(|| panic!("no CHECK on {table}.{column}"))
                .clone()
        };
        assert_eq!(
            allowed("agent_outcomes", "state"),
            round_trips(&OUTCOME_STATES, turn_state)
        );
        assert_eq!(
            allowed("panes", "notification_mode"),
            round_trips(&NOTIFICATION_MODES, notification_mode)
        );
        assert_eq!(
            allowed("daemon_maintenance_operations", "action"),
            round_trips(&MAINTENANCE_ACTIONS, maintenance_action)
        );
        assert_eq!(
            allowed("daemon_maintenance_operations", "state"),
            round_trips(&MAINTENANCE_STATES, maintenance_state)
        );
    }

    #[tokio::test]
    async fn the_migrated_schema_accepts_every_stored_name() {
        let (pool, _, daemon, pane) = crate::tests::harness::agent_pane().await;
        let write = |sql: &'static str, value: String| {
            let pool = pool.clone();
            async move { sqlx::query(sql).bind(value).execute(&pool).await }
        };
        for value in NOTIFICATION_MODES {
            sqlx::query("UPDATE panes SET notification_mode = ? WHERE id = ?")
                .bind(text(value))
                .bind(pane.to_string())
                .execute(&pool)
                .await
                .unwrap();
        }
        for value in OUTCOME_STATES {
            sqlx::query(
                "INSERT INTO agent_outcomes(pane_id, state, event_key, stream_epoch, runtime_sequence)
                 VALUES (?, ?, 'turn', 'epoch', 0)
                 ON CONFLICT(pane_id) DO UPDATE SET state = excluded.state",
            )
            .bind(pane.to_string())
            .bind(text(value))
            .execute(&pool)
            .await
            .unwrap();
        }
        for (index, action) in MAINTENANCE_ACTIONS.into_iter().enumerate() {
            let state = MAINTENANCE_STATES[index % MAINTENANCE_STATES.len()];
            sqlx::query(
                "INSERT INTO daemon_maintenance_operations(
                    daemon_id, operation_id, action, state, phase, started_runtime_id, started_at,
                    updated_at
                 ) VALUES (?, ?, ?, ?, 'phase', 'runtime', 0, 0)
                 ON CONFLICT(daemon_id) DO UPDATE SET action = excluded.action,
                    state = excluded.state",
            )
            .bind(daemon.to_string())
            .bind(uuid::Uuid::now_v7().to_string())
            .bind(text(action))
            .bind(text(state))
            .execute(&pool)
            .await
            .unwrap();
        }
        // A name no variant has is refused, and an outcome never stores an unfinished turn.
        assert!(
            write(
                "UPDATE daemon_maintenance_operations SET action = ?",
                "reinstall".into()
            )
            .await
            .is_err()
        );
        assert!(
            write("UPDATE panes SET notification_mode = ?", "off".into())
                .await
                .is_err()
        );
        assert!(
            write("UPDATE agent_outcomes SET state = ?", text(Running))
                .await
                .is_err()
        );
    }
}
