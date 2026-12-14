//! A membership loss and the rotation it triggers share the same SQLite writer.
use std::collections::{BTreeMap, HashSet};

use sqlx::SqliteConnection;
use stoa_domain::DaemonId;
use uuid::Uuid;

use crate::{
    AppState,
    error::{AppError, AppResult},
};

// A device can be named directly or through an Android installation. Pane records find
// their Host through the Workspace. Session-wide state has no Host and survives a Host loss.
macro_rules! device_state {
    ($table:literal, $host:literal, $device:literal) => {
        concat!(
            "DELETE FROM ",
            $table,
            " AS record WHERE ",
            $host,
            " = ? AND ",
            $device,
            " IN (SELECT value FROM json_each(?))"
        )
    };
}

macro_rules! pane_device_state {
    ($table:literal, $device:literal) => {
        device_state!(
            $table,
            "(SELECT w.daemon_id FROM panes p
             JOIN tabs t ON t.id = p.tab_id JOIN workspaces w ON w.id = t.workspace_id
             WHERE p.id = record.pane_id)",
            $device
        )
    };
}

const DEVICE_STATE: &[&str] = &[
    device_state!("host_key_envelopes", "daemon_id", "device_id"),
    device_state!("host_deliveries", "daemon_id", "device_id"),
    device_state!("pending_pairings", "daemon_id", "device_id"),
    device_state!("access_device_messages", "daemon_id", "to_device_id"),
    device_state!("host_registration_intents", "daemon_id", "device_id"),
    device_state!("access_invites", "daemon_id", "created_by_device"),
    device_state!(
        "access_redemption_hosts",
        "daemon_id",
        "(SELECT device_id FROM access_redemption_intents WHERE intent_hash = record.intent_hash)"
    ),
    device_state!(
        "access_invite_ring_hosts",
        "daemon_id",
        "(SELECT created_by_device FROM access_invites WHERE id = record.invite_id)"
    ),
    pane_device_state!("notification_targets", "device_id"),
    pane_device_state!(
        "agent_completion_deliveries",
        "(SELECT device_id FROM client_installations WHERE id = record.installation_id)"
    ),
    pane_device_state!(
        "agent_notification_contents",
        "(SELECT device_id FROM client_installations WHERE id = record.recipient)"
    ),
];

pub(crate) async fn record(
    connection: &mut SqliteConnection,
    affected: Vec<(String, String)>,
) -> AppResult<Vec<DaemonId>> {
    let mut groups = BTreeMap::<String, Vec<String>>::new();
    for (daemon, device) in affected {
        groups.entry(daemon).or_default().push(device);
    }
    let mut changed = Vec::with_capacity(groups.len());
    for (daemon, devices) in groups {
        let removed = serde_json::to_string(&devices)
            .map_err(|_| AppError::internal("encoding Host removals"))?;
        let revision: i64 = sqlx::query_scalar(
            "UPDATE daemons SET removal_revision = removal_revision + 1, rotation_pending = 1
             WHERE id = ? RETURNING removal_revision",
        )
        .bind(&daemon)
        .fetch_one(&mut *connection)
        .await?;
        sqlx::query(
            "INSERT INTO host_removals(daemon_id, removal_revision, device_ids) VALUES (?, ?, ?)",
        )
        .bind(&daemon)
        .bind(revision)
        .bind(&removed)
        .execute(&mut *connection)
        .await?;
        for &sql in DEVICE_STATE {
            sqlx::query(sql)
                .bind(&daemon)
                .bind(&removed)
                .execute(&mut *connection)
                .await?;
        }
        changed.push(DaemonId::from_uuid(
            Uuid::parse_str(&daemon).map_err(|_| AppError::internal("invalid stored Host ID"))?,
        ));
    }
    Ok(changed)
}

pub(crate) async fn changed(state: &AppState, hosts: impl IntoIterator<Item = DaemonId>) {
    for host in hosts {
        if let Err(error) = publish(state, host).await {
            tracing::warn!(daemon_id = %host, %error, "Host key rotation notification deferred");
        }
    }
}

async fn publish(state: &AppState, host: DaemonId) -> AppResult<()> {
    let (terminal_panes, agent_panes) = tokio::try_join!(
        crate::panes::terminal_panes_for_daemon(&state.pool, host),
        crate::panes::agent_pane_ids(&state.pool, host),
    )?;
    state
        .hub
        .disconnect_terminal_clients(&terminal_panes.into_iter().collect())
        .await;
    let pane_ids: HashSet<_> = agent_panes.into_iter().collect();
    state.hub.disconnect_member_agent_clients(&pane_ids).await;
    crate::host_keys::send_recipients(state, host).await
}
