//! The relay keeps command order within each Pane across reconnects. Recovery or an upload on
//! one Pane must leave other Panes able to attach, without unbounded tasks or pending payloads.
use std::{
    collections::{HashSet, VecDeque},
    future::Future,
    sync::Arc,
    time::{Duration, Instant},
};

use futures_util::{StreamExt, stream::FuturesUnordered};
use stoa_domain::PaneId;
use stoa_protocol::AgentClientMessage;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc};

use crate::agent::AgentManager;

const WAITING: usize = 64;
const ACTIVE: usize = 4;

struct Command {
    message: AgentClientMessage,
    /// The language the asking device reads, when its attachment named one; else this Host's.
    language: Option<stoa_text::Language>,
    received: Instant,
    /// The room a command takes in the queue; a detach takes none (see `detach`).
    waiting: Option<OwnedSemaphorePermit>,
}

#[derive(Clone)]
pub(crate) struct AgentQueue {
    send: mpsc::UnboundedSender<Command>,
    capacity: Arc<Semaphore>,
}

impl AgentQueue {
    pub(crate) fn new(
        manager: Arc<AgentManager>,
        route: &'static str,
    ) -> (Self, impl Future<Output = ()>) {
        let (send, requests) = mpsc::unbounded_channel();
        let queue = Self {
            send,
            capacity: Arc::new(Semaphore::new(WAITING)),
        };
        (
            queue,
            dispatch(requests, route, move |message| {
                let manager = manager.clone();
                async move { manager.handle(message).await }
            }),
        )
    }

    pub(crate) fn submit(
        &self,
        message: AgentClientMessage,
        language: Option<stoa_text::Language>,
    ) -> Result<(), ()> {
        if matches!(message, AgentClientMessage::Detach { .. }) {
            return self.detach(message);
        }
        let waiting = self.capacity.clone().try_acquire_owned().map_err(|_| ())?;
        self.send
            .send(Command {
                message,
                language,
                received: Instant::now(),
                waiting: Some(waiting),
            })
            .map_err(|_| ())
    }

    /// Queues an attachment's detach even when the queue is full, in order after the commands
    /// it already holds for that Pane. Each attachment ends once, so detaches stay bounded by the
    /// attachments there were, and a full queue never leaves an attachment and its file watches
    /// behind.
    pub(crate) fn detach(&self, message: AgentClientMessage) -> Result<(), ()> {
        debug_assert!(matches!(message, AgentClientMessage::Detach { .. }));
        self.send
            .send(Command {
                message,
                language: None,
                received: Instant::now(),
                waiting: None,
            })
            .map_err(|_| ())
    }
}

async fn dispatch<F: Future<Output = ()>>(
    mut requests: mpsc::UnboundedReceiver<Command>,
    route: &'static str,
    handle: impl Fn(AgentClientMessage) -> F,
) {
    let mut pending = VecDeque::<Command>::new();
    let mut busy = HashSet::<PaneId>::new();
    let mut running = FuturesUnordered::new();
    let mut closed = false;
    loop {
        while busy.len() < ACTIVE {
            let Some(index) = pending
                .iter()
                .position(|c| !busy.contains(&c.message.pane_id()))
            else {
                break;
            };
            let Command {
                message,
                language,
                received,
                waiting,
            } = pending.remove(index).expect("pending command");
            let pane = message.pane_id();
            busy.insert(pane);
            drop(waiting);
            if let AgentClientMessage::Attach { attachment_id, .. } = &message {
                let wait = received.elapsed();
                crate::telemetry::event("daemon.agent_attach_dequeued")
                    .duration(wait)
                    .attr("pane", pane.to_string())
                    .attr("route", route)
                    .trace(attachment_id.as_u128())
                    .emit();
                if wait >= Duration::from_secs(3) {
                    tracing::warn!(pane_id = %pane, trace = %attachment_id, elapsed_ms = wait.as_millis(), "Agent attach command queue slow");
                }
            }
            // The command's answers and errors take the asking device's language.
            let work = handle(message);
            let language = language.unwrap_or_else(stoa_text::Language::system);
            running.push(async move {
                stoa_text::scope(language, work).await;
                pane
            });
        }
        if closed && running.is_empty() {
            return;
        }
        tokio::select! {
            Some(pane) = running.next(), if !running.is_empty() => { busy.remove(&pane); }
            received = requests.recv(), if !closed => match received {
                Some(command) => pending.push_back(command),
                None => closed = true,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::Notify;
    use uuid::Uuid;

    /// A full queue refuses commands but still takes detaches, so ending attachments are never
    /// lost to it.
    #[test]
    fn a_full_queue_still_takes_a_detach() {
        let (send, mut receive) = mpsc::unbounded_channel();
        let queue = AgentQueue {
            send,
            capacity: Arc::new(Semaphore::new(0)),
        };
        let pane_id = PaneId::new();
        let attachment_id = Uuid::new_v4();
        assert!(
            queue
                .submit(
                    AgentClientMessage::Attach {
                        pane_id,
                        attachment_id,
                        stream_epoch: None,
                        after_sequence: None,
                        snapshot_base: None,
                    },
                    None
                )
                .is_err()
        );
        queue
            .submit(
                AgentClientMessage::Detach {
                    pane_id,
                    attachment_id,
                },
                None,
            )
            .unwrap();
        assert!(matches!(
            receive.try_recv().unwrap().message,
            AgentClientMessage::Detach { .. }
        ));
    }

    #[tokio::test]
    async fn a_waiting_command_blocks_only_its_own_pane() {
        let (send, receive) = mpsc::unbounded_channel();
        let queue = AgentQueue {
            send,
            capacity: Arc::new(Semaphore::new(WAITING)),
        };
        let a = PaneId::new();
        let b = PaneId::new();
        let first = Uuid::new_v4();
        let second = Uuid::new_v4();
        let third = Uuid::new_v4();
        let release = Arc::new(Notify::new());
        let gate = release.clone();
        let (begun, mut observed) = mpsc::unbounded_channel();
        let worker = tokio::spawn(dispatch(receive, "shared", move |m| {
            let gate = gate.clone();
            let begun = begun.clone();
            async move {
                let id = m.attachment_id();
                begun.send(id).unwrap();
                if id == first {
                    gate.notified().await
                }
            }
        }));
        let submit = |pane_id, attachment_id| {
            queue
                .submit(
                    AgentClientMessage::Detach {
                        pane_id,
                        attachment_id,
                    },
                    None,
                )
                .unwrap()
        };
        submit(a, first);
        assert_eq!(observed.recv().await, Some(first));
        submit(a, second);
        submit(b, third);
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(1), observed.recv())
                .await
                .unwrap(),
            Some(third)
        );
        assert!(observed.try_recv().is_err());
        release.notify_one();
        assert_eq!(observed.recv().await, Some(second));
        drop(queue);
        worker.await.unwrap();
    }
}
