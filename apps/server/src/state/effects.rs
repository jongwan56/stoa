//! Host effects applied outside the SQLite writer.
use crate::hub::Hub;
use std::collections::HashSet;
use stoa_domain::{DaemonId, PaneId};
use stoa_protocol::DaemonServerMessage;
use uuid::Uuid;

/// Host runtime work a mutation implies, done once it committed.
pub(crate) enum RuntimeEffect {
    CloseTerminal {
        daemon_id: DaemonId,
        pane_id: PaneId,
    },
    ForgetPreview {
        daemon_id: DaemonId,
        pane_id: PaneId,
    },
    CloseAgent {
        daemon_id: DaemonId,
        pane_id: PaneId,
    },
}

/// Does what a committed mutation implies on its Hosts: starts its new Terminals and closes the
/// runtimes of the Panes it removed or converted, then disconnects the clients attached to those.
pub(crate) async fn run(hub: &Hub, effects: Vec<RuntimeEffect>) {
    let mut closed_terminals = HashSet::new();
    let mut closed_agents = HashSet::new();
    for effect in effects {
        match effect {
            RuntimeEffect::CloseTerminal { daemon_id, pane_id } => {
                closed_terminals.insert(pane_id);
                let _ = hub
                    .send_daemon_control(
                        daemon_id,
                        DaemonServerMessage::CloseTerminal {
                            request_id: Uuid::now_v7(),
                            pane_id,
                        },
                    )
                    .await;
            }
            RuntimeEffect::ForgetPreview { daemon_id, pane_id } => {
                let hub = hub.clone();
                tokio::spawn(async move {
                    let _ = hub
                        .preview_state(
                            daemon_id,
                            Uuid::nil(),
                            stoa_protocol::PreviewStateAction::ForgetPane { pane_id },
                        )
                        .await;
                });
            }
            RuntimeEffect::CloseAgent { daemon_id, pane_id } => {
                closed_agents.insert(pane_id);
                hub.remove_agent_status(pane_id).await;
                let _ = hub
                    .send_daemon_control(
                        daemon_id,
                        DaemonServerMessage::CloseAgent {
                            request_id: Uuid::now_v7(),
                            pane_id,
                        },
                    )
                    .await;
            }
        }
    }
    hub.close_terminal_clients(&closed_terminals).await;
    hub.disconnect_agent_clients(&closed_agents).await;
}

pub(crate) async fn ensure_stored_terminal(
    hub: &Hub,
    daemon_id: DaemonId,
    pane_id: PaneId,
    source_pane_id: Option<PaneId>,
    recovery_cwd: Option<stoa_protocol::Sealed>,
) -> bool {
    let request_id = Uuid::now_v7();
    hub.ensure_terminal(
        daemon_id,
        request_id,
        DaemonServerMessage::EnsureStoredTerminal {
            request_id,
            pane_id,
            source_pane_id,
            recovery_cwd,
            rows: 24,
            cols: 80,
        },
    )
    .await
}
