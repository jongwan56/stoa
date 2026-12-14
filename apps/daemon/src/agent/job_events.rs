//! The job engine needs ordered turn transitions even when a slow gate outlives the
//! live broadcast buffer. Keep only those small events and coalesce anchor refreshes.
use super::*;

pub(crate) enum PaneEvent {
    Snapshot(AgentTurnState),
    Turn(AgentTurnState),
    Approval,
}

#[derive(Default)]
pub(crate) struct Batch {
    pub anchors: HashSet<PaneId>,
    pub transitions: Vec<(PaneId, PaneEvent)>,
}

#[derive(Default)]
pub(crate) struct JobEvents {
    pending: std::sync::Mutex<Batch>,
    ready: tokio::sync::Notify,
}

impl JobEvents {
    pub(super) fn record(&self, message: &AgentDaemonMessage) {
        let pane = message.pane_id();
        let mut batch = self.pending.lock().unwrap();
        batch.anchors.insert(pane);
        let event = match message {
            AgentDaemonMessage::StatusSnapshot { state, .. } => Some(PaneEvent::Snapshot(*state)),
            AgentDaemonMessage::TurnState { state, .. } => Some(PaneEvent::Turn(*state)),
            AgentDaemonMessage::Attention {
                reason: AgentAttentionReason::Permission,
                ..
            } => Some(PaneEvent::Approval),
            _ => None,
        };
        if let Some(event) = event {
            batch.transitions.push((pane, event));
        }
        self.ready.notify_one();
    }

    pub(crate) async fn next(&self) -> Batch {
        self.ready.notified().await;
        std::mem::take(&mut *self.pending.lock().unwrap())
    }
}
