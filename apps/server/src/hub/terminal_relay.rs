//! Terminal relays: each Daemon's Terminal socket, the Browser Terminal attachments and the
//! routing between them, plus the Terminal ensure request sent over the control connection.
use std::sync::atomic::{AtomicBool, Ordering};

use super::*;

pub(super) struct TerminalClientRegistration {
    registration: Uuid,
    sender: mpsc::Sender<Vec<u8>>,
    closed: Arc<AtomicBool>,
}

pub(super) type TerminalClientMap = HashMap<(PaneId, Uuid), TerminalClientRegistration>;

pub struct TerminalClientHandle {
    pub registration: Uuid,
    pub frames: mpsc::Receiver<Vec<u8>>,
    closed: Arc<AtomicBool>,
}

impl TerminalClientHandle {
    /// Returns true when the Pane was closed or converted rather than the relay disconnecting.
    pub fn was_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }
}

impl Hub {
    /// Sends `EnsureStoredTerminal` and waits up to 6 seconds for the Daemon to report the runtime
    /// ready.
    pub async fn ensure_terminal(
        &self,
        daemon: DaemonId,
        request_id: Uuid,
        message: DaemonServerMessage,
    ) -> bool {
        let Some(connection) = self.ready_daemon(daemon).await else {
            return false;
        };
        let ready = connection
            .request(
                &self.terminal_ensures,
                request_id,
                |waiting| waiting.len() < 128,
                std::time::Duration::from_secs(6),
                message,
            )
            .await;
        ready == Ok(true)
    }

    pub async fn resolve_terminal_ensure(&self, daemon: DaemonId, request_id: Uuid, ready: bool) {
        answer_request(&self.terminal_ensures, daemon, request_id, ready).await;
    }

    pub(crate) async fn register_daemon_terminal(
        &self,
        daemon_id: DaemonId,
        runtime_id: Uuid,
    ) -> (
        Uuid,
        mpsc::Receiver<crate::key_delivery::Queued<Vec<u8>>>,
        bool,
    ) {
        let (registration, receiver) = self.daemon_terminal_relays.register(daemon_id, 256).await;
        let same_runtime = self
            .daemon_terminal_runtime_ids
            .write()
            .await
            .insert(daemon_id, runtime_id)
            == Some(runtime_id);
        (registration, receiver, same_runtime)
    }

    pub async fn unregister_daemon_terminal(&self, daemon_id: DaemonId, registration: Uuid) {
        self.daemon_terminal_relays
            .remove_if(&daemon_id, registration)
            .await;
    }

    pub(crate) async fn send_terminal_to_daemon(
        &self,
        daemon_id: DaemonId,
        frame: Vec<u8>,
        epoch: Option<crate::key_delivery::Epoch>,
    ) -> bool {
        self.daemon_terminal_relays
            .sender(&daemon_id)
            .await
            .is_some_and(|sender| {
                sender
                    .try_send(crate::key_delivery::Queued { frame, epoch })
                    .is_ok()
            })
    }

    pub async fn register_terminal_client(
        &self,
        pane_id: PaneId,
        attachment_id: Uuid,
    ) -> TerminalClientHandle {
        let registration = Uuid::now_v7();
        let (sender, frames) = mpsc::channel(256);
        let closed = Arc::new(AtomicBool::new(false));
        self.terminal_clients.write().await.insert(
            (pane_id, attachment_id),
            TerminalClientRegistration {
                registration,
                sender,
                closed: Arc::clone(&closed),
            },
        );
        TerminalClientHandle {
            registration,
            frames,
            closed,
        }
    }

    pub async fn unregister_terminal_client(
        &self,
        pane_id: PaneId,
        attachment_id: Uuid,
        registration: Uuid,
    ) -> bool {
        let mut clients = self.terminal_clients.write().await;
        if clients
            .get(&(pane_id, attachment_id))
            .is_some_and(|current| current.registration == registration)
        {
            clients.remove(&(pane_id, attachment_id));
            true
        } else {
            false
        }
    }

    /// Drops Terminal attachments for Panes that were closed or converted, telling their shared
    /// sockets to remove only those attachments while keeping the connection open for other Panes.
    pub async fn close_terminal_clients(&self, pane_ids: &HashSet<PaneId>) {
        if pane_ids.is_empty() {
            return;
        }
        let mut clients = self.terminal_clients.write().await;
        clients.retain(|(pane_id, _), entry| {
            if pane_ids.contains(pane_id) {
                entry.closed.store(true, Ordering::Release);
                false
            } else {
                true
            }
        });
    }

    pub async fn disconnect_terminal_clients(&self, pane_ids: &HashSet<PaneId>) {
        self.terminal_clients
            .write()
            .await
            .retain(|(pane_id, _), _| !pane_ids.contains(pane_id));
    }

    pub async fn route_terminal_from_daemon(&self, bytes: Vec<u8>) -> bool {
        let Ok(frame) = TerminalFrame::decode(&bytes) else {
            return false;
        };
        let targets = {
            let clients = self.terminal_clients.read().await;
            if frame.attachment_id.is_nil() {
                clients
                    .iter()
                    .filter(|((pane_id, _), _)| *pane_id == frame.pane_id)
                    .map(|(key, entry)| (*key, entry.sender.clone()))
                    .collect::<Vec<_>>()
            } else {
                clients
                    .get(&(frame.pane_id, frame.attachment_id))
                    .map(|entry| entry.sender.clone())
                    .map(|sender| ((frame.pane_id, frame.attachment_id), sender))
                    .into_iter()
                    .collect()
            }
        };
        let mut delivered = false;
        let mut failed = Vec::new();
        for (key, sender) in targets {
            if sender.try_send(bytes.clone()).is_ok() {
                delivered = true;
            } else {
                failed.push((key, sender));
            }
        }
        if !failed.is_empty() {
            tracing::warn!(
                pane_id = %frame.pane_id,
                attachment_count = failed.len(),
                "terminal client output queue filled; disconnecting slow attachments"
            );
            let mut clients = self.terminal_clients.write().await;
            for (key, failed_sender) in failed {
                if clients
                    .get(&key)
                    .is_some_and(|current| current.sender.same_channel(&failed_sender))
                {
                    clients.remove(&key);
                }
            }
        }
        delivered
    }
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, Instant};

    use stoa_protocol::{TerminalFrame, TerminalFrameKind};

    use super::*;

    #[tokio::test]
    async fn terminal_registry_routes_targeted_and_broadcast_frames_with_low_overhead() {
        let (_pool, hub) = crate::tests::harness::hub().await;
        let daemon_id = DaemonId::new();
        let pane_id = PaneId::new();
        let first = Uuid::now_v7();
        let second = Uuid::now_v7();
        let (_registration, mut daemon, _) = hub
            .register_daemon_terminal(daemon_id, Uuid::now_v7())
            .await;
        let mut first_client = hub.register_terminal_client(pane_id, first).await;
        let mut second_client = hub.register_terminal_client(pane_id, second).await;

        let mut input = TerminalFrame::new(TerminalFrameKind::Input, pane_id);
        input.attachment_id = first;
        let bytes = input.encode().unwrap();
        assert!(
            hub.send_terminal_to_daemon(daemon_id, bytes.clone(), None)
                .await
        );
        assert_eq!(daemon.recv().await.unwrap().frame, bytes);

        let mut output = TerminalFrame::new(TerminalFrameKind::Output, pane_id);
        output.payload = b"ok".to_vec();
        let bytes = output.encode().unwrap();
        assert!(hub.route_terminal_from_daemon(bytes.clone()).await);
        assert_eq!(first_client.frames.recv().await.unwrap(), bytes);
        assert_eq!(second_client.frames.recv().await.unwrap(), bytes);

        let mut samples = Vec::with_capacity(1000);
        for _ in 0..1000 {
            let started = Instant::now();
            assert!(
                hub.send_terminal_to_daemon(daemon_id, Vec::new(), None)
                    .await
            );
            daemon.recv().await.unwrap();
            samples.push(started.elapsed());
        }
        samples.sort_unstable();
        let p95 = samples[949];
        eprintln!("terminal registry enqueue+dequeue p95: {p95:?}");
        assert!(p95 < Duration::from_millis(10));
    }

    #[tokio::test]
    async fn daemon_relay_epoch_disconnects_only_its_terminal_clients() {
        let (_pool, hub) = crate::tests::harness::hub().await;
        let first_pane = PaneId::new();
        let second_pane = PaneId::new();
        let mut first = hub
            .register_terminal_client(first_pane, Uuid::now_v7())
            .await;
        let mut second = hub
            .register_terminal_client(second_pane, Uuid::now_v7())
            .await;
        hub.disconnect_terminal_clients(&HashSet::from([first_pane]))
            .await;
        assert!(first.frames.recv().await.is_none());
        assert!(!first.was_closed());
        assert!(second.frames.try_recv().is_err());
    }

    #[tokio::test]
    async fn closing_terminal_panes_marks_their_attachments_closed_without_affecting_others() {
        let (_pool, hub) = crate::tests::harness::hub().await;
        let first_pane = PaneId::new();
        let second_pane = PaneId::new();
        let mut first = hub
            .register_terminal_client(first_pane, Uuid::now_v7())
            .await;
        let mut second = hub
            .register_terminal_client(second_pane, Uuid::now_v7())
            .await;
        // Closing a pane marks the attachment closed even when its output queue is completely full.
        let mut output = TerminalFrame::new(TerminalFrameKind::Output, first_pane);
        output.payload = b"burst".to_vec();
        let bytes = output.encode().unwrap();
        for _ in 0..256 {
            assert!(hub.route_terminal_from_daemon(bytes.clone()).await);
        }
        hub.close_terminal_clients(&HashSet::from([first_pane]))
            .await;
        for _ in 0..256 {
            assert_eq!(first.frames.recv().await.as_deref(), Some(bytes.as_slice()));
        }
        assert!(first.frames.recv().await.is_none());
        assert!(first.was_closed());
        assert!(!second.was_closed());
        assert!(second.frames.try_recv().is_err());
    }

    #[tokio::test]
    async fn stale_terminal_registration_cannot_remove_its_replacement() {
        let (_pool, hub) = crate::tests::harness::hub().await;
        let pane_id = PaneId::new();
        let attachment_id = Uuid::now_v7();
        let mut first = hub.register_terminal_client(pane_id, attachment_id).await;
        let mut second = hub.register_terminal_client(pane_id, attachment_id).await;

        assert!(
            !hub.unregister_terminal_client(pane_id, attachment_id, first.registration)
                .await
        );
        let mut output = TerminalFrame::new(TerminalFrameKind::Output, pane_id);
        output.attachment_id = attachment_id;
        let bytes = output.encode().unwrap();
        assert!(hub.route_terminal_from_daemon(bytes.clone()).await);
        assert!(first.frames.recv().await.is_none());
        assert_eq!(second.frames.recv().await.unwrap(), bytes);
    }
}
