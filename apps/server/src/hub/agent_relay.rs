//! Agent relays: each Daemon's Agent socket, the Browser Agent attachments and the routing
//! between them.
use super::*;

pub(super) type AgentClientMap = HashMap<(PaneId, Uuid), AgentClient>;

pub(super) struct AgentClient {
    registration: Uuid,
    sender: mpsc::Sender<AgentFrame>,
    #[cfg(test)]
    attach: String,
    guest: bool,
}

/// Preserve the original wire text while reusing already-parsed routing metadata.
#[derive(Clone)]
pub struct AgentFrame {
    pub text: String,
    pub kind: AgentFrameKind,
    pub received_at: Instant,
    pub routed_at: Instant,
}

#[derive(Clone, Copy)]
pub enum AgentFrameKind {
    Snapshot { index: u32, count: u32 },
    WorkspaceReady { attachment_id: Uuid },
    Error,
    Other,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct AgentRouteOutcome {
    pub delivered: bool,
    pub completed_pane_id: Option<PaneId>,
    pub question_created: bool,
    pub retry_required: bool,
}

impl Hub {
    pub(super) async fn agent_lifecycle(&self, daemon: DaemonId) -> Arc<Mutex<()>> {
        self.daemon_agent_lifecycle
            .lock()
            .await
            .entry(daemon)
            .or_default()
            .clone()
    }

    pub(crate) async fn current_agent_relay(
        &self,
        daemon: DaemonId,
        registration: Uuid,
    ) -> Option<OwnedMutexGuard<()>> {
        let guard = self.agent_lifecycle(daemon).await.lock_owned().await;
        self.daemon_agent_relays
            .read()
            .await
            .get(&daemon)
            .is_some_and(|(current, _)| *current == registration)
            .then_some(guard)
    }

    pub(crate) async fn route_registered_agent(
        &self,
        daemon: DaemonId,
        registration: Uuid,
        text: String,
        header: &AgentDaemonHeader,
        message: Option<&AgentDaemonMessage>,
        received_at: Instant,
    ) -> AgentRouteOutcome {
        let Some(_guard) = self.current_agent_relay(daemon, registration).await else {
            tracing::warn!(%daemon, %registration, "Ignored event from superseded Agent relay");
            return AgentRouteOutcome::default();
        };
        self.route_parsed_agent(text, header, message, received_at)
            .await
    }

    #[cfg(test)]
    pub(crate) async fn register_daemon_agent(
        &self,
        daemon_id: DaemonId,
        runtime_id: Uuid,
    ) -> (
        Uuid,
        mpsc::Receiver<crate::key_delivery::Queued<String>>,
        bool,
    ) {
        let _guard = self.agent_lifecycle(daemon_id).await.lock_owned().await;
        self.register_agent_relay_unlocked(daemon_id, runtime_id)
            .await
    }

    pub(crate) async fn register_current_daemon_agent(
        &self,
        daemon_id: DaemonId,
        runtime_id: Uuid,
    ) -> Option<(
        Uuid,
        mpsc::Receiver<crate::key_delivery::Queued<String>>,
        bool,
    )> {
        let _guard = self.agent_lifecycle(daemon_id).await.lock_owned().await;
        if self
            .daemon_controls
            .read()
            .await
            .get(&daemon_id)
            .is_some_and(|control| control.runtime_id != runtime_id)
        {
            return None;
        }
        Some(
            self.register_agent_relay_unlocked(daemon_id, runtime_id)
                .await,
        )
    }

    async fn register_agent_relay_unlocked(
        &self,
        daemon_id: DaemonId,
        runtime_id: Uuid,
    ) -> (
        Uuid,
        mpsc::Receiver<crate::key_delivery::Queued<String>>,
        bool,
    ) {
        let registration = Uuid::now_v7();
        let (sender, receiver) = mpsc::channel(256);
        let same_runtime = self
            .daemon_agent_runtime_ids
            .write()
            .await
            .insert(daemon_id, runtime_id)
            == Some(runtime_id);
        self.daemon_agent_relays
            .write()
            .await
            .insert(daemon_id, (registration, sender));
        (registration, receiver, same_runtime)
    }

    pub async fn unregister_daemon_agent(&self, daemon_id: DaemonId, registration: Uuid) {
        let _guard = self.agent_lifecycle(daemon_id).await.lock_owned().await;
        let mut relays = self.daemon_agent_relays.write().await;
        if relays
            .get(&daemon_id)
            .is_some_and(|entry| entry.0 == registration)
        {
            relays.remove(&daemon_id);
        }
    }

    pub(crate) async fn send_agent_to_daemon(
        &self,
        daemon_id: DaemonId,
        frame: String,
        epoch: Option<crate::key_delivery::Epoch>,
    ) -> bool {
        let sender = self
            .daemon_agent_relays
            .read()
            .await
            .get(&daemon_id)
            .map(|entry| entry.1.clone());
        sender.is_some_and(|sender| {
            sender
                .try_send(crate::key_delivery::Queued { frame, epoch })
                .is_ok()
        })
    }

    pub async fn register_agent_client(
        &self,
        pane_id: PaneId,
        attachment_id: Uuid,
        attach: String,
    ) -> (Uuid, mpsc::Receiver<AgentFrame>) {
        self.register_agent_viewer(pane_id, attachment_id, attach, false)
            .await
    }

    pub async fn register_agent_viewer(
        &self,
        pane_id: PaneId,
        attachment_id: Uuid,
        _attach: String,
        guest: bool,
    ) -> (Uuid, mpsc::Receiver<AgentFrame>) {
        let registration = Uuid::now_v7();
        let (sender, receiver) = mpsc::channel(256);
        self.agent_clients.write().await.insert(
            (pane_id, attachment_id),
            AgentClient {
                registration,
                sender,
                #[cfg(test)]
                attach: _attach,
                guest,
            },
        );
        (registration, receiver)
    }

    #[cfg(test)]
    pub async fn agent_client_attaches(&self, pane_ids: &HashSet<PaneId>) -> Vec<String> {
        self.agent_clients
            .read()
            .await
            .iter()
            .filter(|((pane_id, _), _)| pane_ids.contains(pane_id))
            .map(|(_, client)| client.attach.clone())
            .collect()
    }

    pub async fn unregister_agent_client(
        &self,
        pane_id: PaneId,
        attachment_id: Uuid,
        registration: Uuid,
    ) -> bool {
        let mut clients = self.agent_clients.write().await;
        let key = (pane_id, attachment_id);
        if clients
            .get(&key)
            .is_some_and(|client| client.registration == registration)
        {
            clients.remove(&key);
            true
        } else {
            false
        }
    }

    pub async fn disconnect_agent_clients(&self, pane_ids: &HashSet<PaneId>) {
        self.agent_clients
            .write()
            .await
            .retain(|(pane_id, _), _| !pane_ids.contains(pane_id));
    }

    pub(crate) async fn disconnect_member_agent_clients(&self, pane_ids: &HashSet<PaneId>) {
        self.agent_clients
            .write()
            .await
            .retain(|(pane_id, _), client| client.guest || !pane_ids.contains(pane_id));
    }

    #[cfg(test)]
    pub async fn route_agent_from_daemon(&self, text: String) -> AgentRouteOutcome {
        let received_at = Instant::now();
        let Ok(header) = serde_json::from_str::<AgentDaemonHeader>(&text) else {
            return AgentRouteOutcome::default();
        };
        let message = serde_json::from_str::<AgentDaemonMessage>(&text).ok();
        self.route_parsed_agent(text, &header, message.as_ref(), received_at)
            .await
    }

    /// The gateway authorized this exact text by its header already. Route it unchanged
    /// (including unknown additive fields and events this Server does not model) and
    /// interpret only the events it parsed.
    pub(crate) async fn reject_agent_attachment(&self, pane: PaneId, attachment: Uuid) {
        self.agent_clients.write().await.remove(&(pane, attachment));
    }

    pub(crate) async fn route_parsed_agent(
        &self,
        text: String,
        header: &AgentDaemonHeader,
        message: Option<&AgentDaemonMessage>,
        received_at: Instant,
    ) -> AgentRouteOutcome {
        let pane_id = header.pane_id;
        let attachment = header.attachment_id;
        let persisted = match message {
            Some(message) => self.persist_agent_message(message).await,
            None => Ok((None, false)),
        };
        let (completed_pane_id, question_created) = match persisted {
            Ok(result) => result,
            Err(error) => {
                tracing::error!(%pane_id, kind=crate::error::database_error_kind(&error), "Agent message persistence failed; retry required");
                return AgentRouteOutcome {
                    retry_required: true,
                    ..Default::default()
                };
            }
        };
        let targets = {
            let clients = self.agent_clients.read().await;
            clients
                .iter()
                .filter(|((candidate_pane, candidate_attachment), client)| {
                    *candidate_pane == pane_id
                        && attachment.map_or(!client.guest, |id| id == *candidate_attachment)
                })
                .map(|(key, client)| (*key, client.registration, client.sender.clone()))
                .collect::<Vec<_>>()
        };
        let frame = AgentFrame {
            text,
            kind: match (header.kind.as_str(), header.chunk_index, header.chunk_count) {
                ("snapshot", Some(index), Some(count)) => AgentFrameKind::Snapshot { index, count },
                ("error", ..) => AgentFrameKind::Error,
                ("provider", ..) => match message {
                    Some(AgentDaemonMessage::Provider { envelope, .. })
                        if envelope
                            .get("workspaceReady")
                            .and_then(serde_json::Value::as_bool)
                            == Some(true) =>
                    {
                        envelope
                            .get("attachmentId")
                            .and_then(serde_json::Value::as_str)
                            .and_then(|value| Uuid::parse_str(value).ok())
                            .map(|attachment_id| AgentFrameKind::WorkspaceReady { attachment_id })
                            .unwrap_or(AgentFrameKind::Other)
                    }
                    _ => AgentFrameKind::Other,
                },
                _ => AgentFrameKind::Other,
            },
            received_at,
            routed_at: Instant::now(),
        };
        let mut delivered = false;
        for (key, registration, sender) in targets {
            if sender.try_send(frame.clone()).is_ok() {
                delivered = true;
            } else {
                self.unregister_agent_client(key.0, key.1, registration)
                    .await;
            }
        }
        AgentRouteOutcome {
            delivered,
            completed_pane_id,
            question_created,
            retry_required: false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn host_key_events_reach_members_and_addressed_events_reach_only_the_guest() {
        let (_pool, hub) = crate::tests::harness::hub().await;
        let pane = PaneId::new();
        let member = Uuid::now_v7();
        let guest = Uuid::now_v7();
        let (_, mut member_frames) = hub
            .register_agent_viewer(pane, member, String::new(), false)
            .await;
        let (_, mut guest_frames) = hub
            .register_agent_viewer(pane, guest, String::new(), true)
            .await;
        let global =
            serde_json::json!({"type":"provider","paneId":pane,"sealed":"opaque-host-value"})
                .to_string();
        assert!(hub.route_agent_from_daemon(global.clone()).await.delivered);
        assert_eq!(member_frames.recv().await.unwrap().text, global);
        assert!(guest_frames.try_recv().is_err());
        let scoped = serde_json::json!({
            "type":"provider","paneId":pane,"attachmentId":guest,"sealed":"opaque-guest-value"
        })
        .to_string();
        assert!(hub.route_agent_from_daemon(scoped.clone()).await.delivered);
        assert_eq!(guest_frames.recv().await.unwrap().text, scoped);
        assert!(member_frames.try_recv().is_err());
    }

    #[tokio::test]
    async fn relay_registration_distinguishes_transport_reconnect_from_daemon_restart() {
        let (_pool, hub) = crate::tests::harness::hub().await;
        let daemon_id = DaemonId::new();
        let first_runtime = Uuid::now_v7();
        let second_runtime = Uuid::now_v7();

        let (terminal_registration, _, same_terminal_runtime) =
            hub.register_daemon_terminal(daemon_id, first_runtime).await;
        assert!(!same_terminal_runtime);
        hub.unregister_daemon_terminal(daemon_id, terminal_registration)
            .await;
        let (_, _, same_terminal_runtime) =
            hub.register_daemon_terminal(daemon_id, first_runtime).await;
        assert!(same_terminal_runtime);
        let (_, _, same_terminal_runtime) = hub
            .register_daemon_terminal(daemon_id, second_runtime)
            .await;
        assert!(!same_terminal_runtime);

        let (agent_registration, _, same_agent_runtime) =
            hub.register_daemon_agent(daemon_id, first_runtime).await;
        assert!(!same_agent_runtime);
        hub.unregister_daemon_agent(daemon_id, agent_registration)
            .await;
        let (_, _, same_agent_runtime) = hub.register_daemon_agent(daemon_id, first_runtime).await;
        assert!(same_agent_runtime);
        let (_, _, same_agent_runtime) = hub.register_daemon_agent(daemon_id, second_runtime).await;
        assert!(!same_agent_runtime);
    }

    #[tokio::test]
    async fn old_agent_cleanup_does_not_remove_a_replacement_attachment() {
        let (_pool, hub) = crate::tests::harness::hub().await;
        let pane_id = PaneId::new();
        let attachment_id = Uuid::now_v7();
        let (old, _old_receiver) = hub
            .register_agent_client(pane_id, attachment_id, "old".into())
            .await;
        let (current, _current_receiver) = hub
            .register_agent_client(pane_id, attachment_id, "new".into())
            .await;
        assert!(
            !hub.unregister_agent_client(pane_id, attachment_id, old)
                .await
        );
        assert_eq!(
            hub.agent_client_attaches(&HashSet::from([pane_id])).await,
            vec!["new"]
        );
        assert!(
            hub.unregister_agent_client(pane_id, attachment_id, current)
                .await
        );
        assert!(
            hub.agent_client_attaches(&HashSet::from([pane_id]))
                .await
                .is_empty()
        );
    }

    #[tokio::test]
    async fn retained_agent_clients_expose_their_attach_for_relay_handover() {
        let (_pool, hub) = crate::tests::harness::hub().await;
        let pane_id = PaneId::new();
        let attachment_id = Uuid::now_v7();
        let attach = serde_json::to_string(&stoa_protocol::AgentClientMessage::Attach {
            pane_id,
            attachment_id,
            stream_epoch: None,
            after_sequence: Some(0),
            snapshot_base: None,
        })
        .unwrap();
        let _client = hub
            .register_agent_client(pane_id, attachment_id, attach.clone())
            .await;
        let other = PaneId::new();

        assert_eq!(
            hub.agent_client_attaches(&HashSet::from([pane_id])).await,
            vec![attach]
        );
        assert!(
            hub.agent_client_attaches(&HashSet::from([other]))
                .await
                .is_empty()
        );
    }
}
