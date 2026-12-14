//! A test Agent Host: the real Agent Process Host keeps each Pane's session, while the Daemon
//! talks to a scripted `ProviderFixture` in place of the agent's CLI process. What the script
//! emits while no Daemon follows a Pane is folded into the snapshot the next Daemon attaches
//! with, as the real Host's replay of the agent's output is (`native::reattach_thin`).
use std::{
    any::Any,
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex as StdMutex},
};

use serde_json::{Value, json};
use stoa_domain::{DaemonId, PaneId};
use tokio::sync::mpsc;

use super::{process_client::ThinSessionClient, wire::SessionEnvironment};
use crate::{
    agent_fixture::ProviderFixture,
    agent_runtime::{native::ThinOpened, session::LocalSession},
    error::{DaemonError, DaemonResult},
    hosted::SessionOpenError,
};

const EVENT_CAPACITY: usize = 2048;

/// The fixture Hosts by the directory they listen in.
static HOSTS: LazyLock<StdMutex<HashMap<PathBuf, Arc<FixtureHost>>>> =
    LazyLock::new(StdMutex::default);

/// A scripted provider behind a fixture Agent Host, and the events of each Pane it runs.
pub(crate) struct FixtureHost {
    runtime: ProviderFixture,
    panes: Arc<StdMutex<Panes>>,
}

#[derive(Default)]
struct Panes {
    sessions: HashMap<PaneId, PaneEvents>,
    /// Numbers each open and each follower, so a stale one never acts for a newer one.
    next: u64,
}

struct PaneEvents {
    opened: u64,
    /// The Daemon session that follows the Pane now, if one does.
    follower: Option<(u64, mpsc::Sender<Value>)>,
    /// What the script emitted while no Daemon followed the Pane.
    missed: Vec<Value>,
}

/// Held by the session a Daemon follows the Pane with; once the Daemon lets go of it, what the
/// script emits waits for the next attach.
struct Following {
    panes: Arc<StdMutex<Panes>>,
    pane_id: PaneId,
    id: u64,
}

impl Drop for Following {
    fn drop(&mut self) {
        let mut panes = self.panes.lock().expect("fixture panes");
        if let Some(pane) = panes.sessions.get_mut(&self.pane_id)
            && pane.follower.as_ref().is_some_and(|(id, _)| *id == self.id)
        {
            pane.follower = None;
        }
    }
}

/// An Agent Host of this generation that listens in `state_dir`, its provider scripted by
/// `runtime`.
pub(crate) fn serve_fixture(
    state_dir: &Path,
    runtime: ProviderFixture,
) -> tokio::task::JoinHandle<()> {
    serve_fixture_at(state_dir, runtime, None)
}

/// A fixture Agent Host that listens in `endpoint` and reports `generation`, such as an older
/// Host's, when given. It takes over the endpoint from a fixture Host there before.
pub(crate) fn serve_fixture_at(
    endpoint: &Path,
    runtime: ProviderFixture,
    generation: Option<u16>,
) -> tokio::task::JoinHandle<()> {
    let task = super::serve_thin_at(endpoint, generation);
    let host = Arc::new(FixtureHost {
        runtime,
        panes: Arc::default(),
    });
    HOSTS
        .lock()
        .expect("fixture Hosts")
        .insert(key(endpoint).expect("fixture Agent Host directory"), host);
    task
}

/// The fixture Host that listens in `endpoint`, if one does.
pub(crate) fn fixture_at(endpoint: &Path) -> Option<Arc<FixtureHost>> {
    let key = key(endpoint)?;
    HOSTS.lock().expect("fixture Hosts").get(&key).cloned()
}

fn key(endpoint: &Path) -> Option<PathBuf> {
    std::fs::canonicalize(endpoint).ok()
}

impl FixtureHost {
    /// Opens the Pane's session in the script and registers it in the Host.
    #[expect(clippy::too_many_arguments)]
    pub(crate) async fn open(
        &self,
        endpoint: PathBuf,
        daemon_id: DaemonId,
        pane_id: PaneId,
        provider: String,
        cwd: PathBuf,
        settings: Option<Value>,
        env: Option<SessionEnvironment>,
        resume: Option<String>,
        released: bool,
        host_generation: u16,
    ) -> DaemonResult<ThinOpened> {
        // Events of the open itself belong to the session.
        let subscription = self.runtime.subscribe();
        let settings = settings.unwrap_or_else(|| json!({}));
        let mut config = settings.clone();
        config["provider"] = json!(provider);
        config["cwd"] = json!(cwd);
        let mut input = json!({"paneId":pane_id,"config":config});
        if let Some(resume) = &resume {
            input["persistence"] = json!({"provider":provider,"sessionId":resume});
        }
        if let Some(env) = &env {
            input["env"] = json!(env);
        }
        if released {
            input["released"] = json!(true);
        }
        let snapshot = self.runtime.request("open", json!([input])).await?;
        let session_id = snapshot["sessionId"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| {
                format!("{}{pane_id}", stoa_domain::PENDING_PROVIDER_SESSION_PREFIX)
            });
        let client = ThinSessionClient::open(
            endpoint,
            daemon_id,
            pane_id,
            provider.clone(),
            session_id.clone(),
            cwd.clone(),
            settings,
            env.clone(),
            Value::Null,
        )
        .await?;
        let opened = {
            let mut panes = self.panes.lock().expect("fixture panes");
            panes.next += 1;
            let opened = panes.next;
            panes.sessions.insert(
                pane_id,
                PaneEvents {
                    opened,
                    follower: None,
                    missed: Vec::new(),
                },
            );
            opened
        };
        let (events, following, _) = self.follow(pane_id);
        tokio::spawn(record(
            Arc::clone(&self.panes),
            subscription,
            pane_id,
            opened,
        ));
        Ok(ThinOpened {
            session: self.session(pane_id, following),
            snapshot,
            events,
            client,
            provider,
            session_id,
            cwd,
            env: env.map(|env| env.0),
            host_generation,
        })
    }

    /// Follows the Pane's session the Host keeps, with the events the script emitted meanwhile.
    pub(crate) async fn attach(
        &self,
        endpoint: PathBuf,
        daemon_id: DaemonId,
        pane_id: PaneId,
        providers: &[&str],
    ) -> Result<ThinOpened, SessionOpenError> {
        let attached = ThinSessionClient::attach(endpoint.clone(), daemon_id, pane_id).await?;
        let held = self
            .panes
            .lock()
            .expect("fixture panes")
            .sessions
            .contains_key(&pane_id);
        // A script that ended took its sessions with it, as an agent's process does.
        if !held || !self.runtime.is_alive() {
            self.panes
                .lock()
                .expect("fixture panes")
                .sessions
                .remove(&pane_id);
            super::client::close(&endpoint, daemon_id, pane_id).await;
            return Err(
                DaemonError::AgentHost(super::wire::HostErrorCode::SessionNotRunning).into(),
            );
        }
        let state = attached.state;
        if !providers.is_empty() && !providers.contains(&state.provider.as_str()) {
            return Err(DaemonError::configuration(format!(
                "Agent Host Pane runs {}, not {}",
                state.provider,
                providers.join(" or ")
            ))
            .into());
        }
        let mut snapshot = LocalSession::Embedded {
            runtime: self.runtime.clone(),
            pane_id,
            _following: None,
        }
        .call("snapshot", json!([]))
        .await?;
        let (events, following, missed) = self.follow(pane_id);
        fold(&mut snapshot, missed);
        let session_id = snapshot["sessionId"]
            .as_str()
            .map_or(state.session_id, str::to_owned);
        Ok(ThinOpened {
            session: self.session(pane_id, following),
            snapshot,
            events,
            client: attached.client,
            provider: state.provider,
            session_id,
            cwd: state.cwd,
            env: state.env.map(|env| env.0),
            host_generation: attached.host_generation,
        })
    }

    /// Makes the next Daemon session the Pane's follower and takes what the script emitted while
    /// none followed it, in one step: every event either was missed or reaches the follower.
    fn follow(&self, pane_id: PaneId) -> (mpsc::Receiver<Value>, Arc<Following>, Vec<Value>) {
        let (sender, receiver) = mpsc::channel(EVENT_CAPACITY);
        let mut panes = self.panes.lock().expect("fixture panes");
        panes.next += 1;
        let id = panes.next;
        let missed = panes
            .sessions
            .get_mut(&pane_id)
            .map_or_else(Vec::new, |pane| {
                pane.follower = Some((id, sender));
                std::mem::take(&mut pane.missed)
            });
        let following = Arc::new(Following {
            panes: Arc::clone(&self.panes),
            pane_id,
            id,
        });
        (receiver, following, missed)
    }

    fn session(&self, pane_id: PaneId, following: Arc<Following>) -> LocalSession {
        LocalSession::Embedded {
            runtime: self.runtime.clone(),
            pane_id,
            _following: Some(following as Arc<dyn Any + Send + Sync>),
        }
    }

    /// The Host closed the Pane's session; the script closes it too.
    pub(crate) async fn closed(&self, pane_id: PaneId) {
        let held = self
            .panes
            .lock()
            .expect("fixture panes")
            .sessions
            .remove(&pane_id);
        if held.is_some() {
            let _ = self.runtime.request("close", json!([pane_id])).await;
        }
    }
}

/// Hands the script's events for the Pane to the Daemon session that follows it, or keeps them
/// for the next attach, until the Pane's session is closed or opened anew.
async fn record(
    panes: Arc<StdMutex<Panes>>,
    mut subscription: mpsc::Receiver<Value>,
    pane_id: PaneId,
    opened: u64,
) {
    while let Some(envelope) = subscription.recv().await {
        if envelope["paneId"] != json!(pane_id) && envelope.get("disconnected").is_none() {
            continue;
        }
        let mut panes = panes.lock().expect("fixture panes");
        let Some(pane) = panes
            .sessions
            .get_mut(&pane_id)
            .filter(|pane| pane.opened == opened)
        else {
            return;
        };
        match &pane.follower {
            Some((_, sender)) => match sender.try_send(envelope) {
                Ok(()) => {}
                Err(mpsc::error::TrySendError::Closed(envelope)) => {
                    pane.follower = None;
                    pane.missed.push(envelope);
                }
                Err(mpsc::error::TrySendError::Full(_)) => {
                    panic!("a fixture Agent Pane's follower fell {EVENT_CAPACITY} events behind")
                }
            },
            None => pane.missed.push(envelope),
        }
    }
}

/// Folds what the script emitted for a Pane no Daemon followed into the snapshot it reattaches
/// with: each event's state fields and timeline row, and each finished turn as the outcome a
/// replayed completion reports.
fn fold(snapshot: &mut Value, missed: Vec<Value>) {
    let mut replayed = 0_u64;
    for mut envelope in missed {
        // The script's own exit ends its sessions; an attach never follows one.
        if envelope.get("disconnected").is_some() {
            continue;
        }
        let event = envelope["event"].take();
        if let Some(row) = envelope.get("row").filter(|row| row.is_object())
            && let Some(rows) = snapshot["timeline"]["rows"].as_array_mut()
        {
            rows.push(row.clone());
        }
        for (key, value) in envelope.as_object().into_iter().flatten() {
            if !matches!(key.as_str(), "paneId" | "epoch" | "event" | "row") {
                snapshot[key] = value.clone();
            }
        }
        if matches!(
            event["type"].as_str(),
            Some("turn_completed" | "turn_failed" | "turn_canceled")
        ) {
            snapshot["lastOutcome"] = event;
            snapshot["completedTurns"] =
                json!(snapshot["completedTurns"].as_u64().unwrap_or(0) + 1);
            replayed += 1;
        }
    }
    if replayed > 0 {
        snapshot["replayedCompletedTurns"] = json!(replayed);
    }
}
