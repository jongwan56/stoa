//! Each Agent Pane's runtime state: the Agent Host state the Daemon projects, the summary items it
//! delivers, its command receipts and the preferences it keeps across Daemon restarts.
use super::recovery::{RecoveryBlock, RecoveryRetries};
use super::*;

const MAX_ITEMS: usize = 2_000;
const MAX_ITEMS_BYTES: usize = 24 * 1024 * 1024;
const SNAPSHOT_MAX_ITEMS: usize = 200;
const SNAPSHOT_MAX_ITEM_BYTES: usize = 2 * 1024 * 1024;
const DEDUPE_OPERATIONS: usize = 4_096;

pub(super) struct AgentRuntime {
    pub(super) projection_parent: Option<PaneId>,
    pub(super) provider_state: Option<Arc<Value>>,
    pub(super) snapshot_transfer: Option<Uuid>,
    pub(super) provider_events: VecDeque<Value>,
    pub(super) provider_epoch: String,
    pub(super) provider_sequence: u64,
    pub(super) provider: String,
    pub(super) thread_id: String,
    pub(super) origin: Option<stoa_domain::PaneOrigin>,
    pub(super) epoch: Uuid,
    pub(super) sequence: u64,
    pub(super) state: AgentTurnState,
    pub(super) turn_id: Option<String>,
    pub(super) order: Vec<String>,
    pub(super) items: BTreeMap<String, AgentTimelineItem>,
    pub(super) item_bytes: usize,
    pub(super) item_sizes: HashMap<String, usize>,
    pub(super) pending: HashSet<String>,
    pub(super) history_complete: bool,
    pub(super) recovery_pending: bool,
    pub(super) recovery_retries: RecoveryRetries,
    pub(super) host_update_required: bool,
    pub(super) host_generation: Option<u16>,
    pub(super) host_update: Option<AgentPaneHostUpdate>,
    pub(super) recovery_block: Option<RecoveryBlock>,
    /// Last confirmed absence, retained across retries until a session is adopted.
    pub(super) recorded_recovery_block: Option<db::AgentRecoveryBlock>,
    pub(super) attachments: HashSet<Uuid>,
    pub(super) attachment_sequences: HashMap<Uuid, u64>,
    pub(super) operations: OperationDedupe,
    pub(super) subagents: BTreeMap<String, AgentSubagent>,
    pub(super) cwd: Option<String>,
    pub(super) metadata: AgentRuntimeMetadata,
    pub(super) last_outcome: Option<AgentTurnState>,
    pub(super) last_outcome_turn_id: Option<String>,
    pub(super) last_outcome_completed_at: Option<i64>,
    /// Monotonically incremented whenever a turn completes, fails or is interrupted in this
    /// runtime, so `stoa pane wait --since` detects fast turns without races.
    pub(super) completed_turns: u64,
    /// The Stoa name last sent to the Host as its agent title, and when.
    pub(super) title_share: Option<(Option<String>, Instant)>,
    /// The name typed in Stoa last offered to the agent's session, and when.
    pub(super) name_offer: Option<(String, Instant)>,
    /// Whether the agent said it has no place for a session's name.
    pub(super) keeps_no_name: bool,
    /// Whether the Host's snapshot said it reports the Host's attention.
    pub(super) host_attention: bool,
    /// the Host's finished or error attention the user has not cleared.
    pub(super) attention: Option<ProviderAttention>,
    /// Permission attentions whose requests are still pending.
    pub(super) permission_attentions: BTreeMap<String, ProviderAttention>,
    /// The create settings the session runs with, as the Host last reported them.
    pub(super) settings: Option<Value>,
    /// The provider's background work, as the Host last reported the whole set.
    pub(super) background_tasks: Vec<AgentBackgroundTask>,
    /// The title the agent's own CLI keeps for the session, as the Host last reported it; `None`
    /// until a Host that reports it has.
    pub(super) native_title: Option<Option<String>>,
    /// Whether a person set `native_title`, as the Host last reported it; `None` when the agent's
    /// record does not tell.
    pub(super) native_title_named: Option<bool>,
    /// Set when the session moved to another Agent Host, which reads the title anew: until it
    /// reports one, the title the Pane shows stays.
    pub(super) title_moved: bool,
    /// Whether a rewind in this session waits for its next prompt, as the Host last reported it.
    pub(super) rewind_pending: bool,
    /// The requests and final answers not yet saved for search; see `search`.
    pub(super) unsaved_texts: HashSet<String>,
}

/// A provider subagent's status; Pane identity facts carry it serialized.
#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum AgentSubagentStatus {
    Running,
    Completed,
    Failed,
    Interrupted,
}

/// A provider subagent of an Agent Pane, from the Host's subagent list.
#[derive(Clone)]
pub(super) struct AgentSubagent {
    pub(super) thread_id: String,
    pub(super) name: String,
    pub(super) status: AgentSubagentStatus,
    pub(super) summary: Option<String>,
}

/// One attention, as Stoa delivers it to the Server.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProviderAttention {
    pub(crate) reason: stoa_protocol::AgentAttentionReason,
    #[serde(default)]
    pub(crate) turn_id: Option<String>,
    #[serde(default)]
    pub(crate) request_id: Option<String>,
    pub(crate) timestamp: String,
    #[serde(default)]
    pub(crate) preview: Option<String>,
}

impl ProviderAttention {
    pub(super) fn message(
        &self,
        pane_id: PaneId,
        runtime: &mut AgentRuntime,
    ) -> AgentDaemonMessage {
        runtime.sequence += 1;
        AgentDaemonMessage::Attention {
            pane_id,
            stream_epoch: runtime.epoch,
            runtime_sequence: runtime.sequence,
            reason: self.reason,
            turn_id: self.turn_id.clone(),
            request_id: self.request_id.clone(),
            timestamp: self.timestamp.clone(),
            preview: self.preview.clone(),
        }
    }
}

impl AgentRuntime {
    /// the Host's agent, as its latest state reported it.
    pub(super) fn reported_agent(&self) -> Option<&Value> {
        self.provider_events
            .back()
            .map(|event| &event["agent"])
            .filter(|agent| !agent.is_null())
            .or_else(|| self.provider_state.as_ref().map(|state| &state["agent"]))
    }

    /// Whether the agent reports it can open this session again, so another Host can resume it.
    pub(super) fn reports_resumable(&self) -> bool {
        self.reported_agent().is_some_and(|agent| {
            agent["capabilities"]["supportsSessionPersistence"] == serde_json::Value::Bool(true)
        })
    }

    /// Keeps the Host's native title in the Daemon's local projection.
    pub(super) fn update_native_title(&mut self, agent: &Value) {
        if self.projection_parent.is_some() {
            return;
        }
        let Some(title) = agent.get("nativeTitle") else {
            return;
        };
        let title = title
            .as_str()
            .map(str::trim)
            .filter(|title| !title.is_empty())
            .map(str::to_owned);
        if self.title_moved && title.is_none() {
            return;
        }
        self.title_moved = false;
        self.native_title_named = title
            .as_ref()
            .and_then(|_| agent.get("nativeTitleNamed").and_then(Value::as_bool));
        self.native_title = Some(title);
    }

    /// Takes whether a rewind waits for its next prompt from an agent payload; a payload without
    /// the field, from an agent that does not rewind, leaves it alone.
    pub(super) fn update_rewind_pending(&mut self, agent: &Value) {
        if let Some(pending) = agent.get("rewindPending").and_then(Value::as_bool) {
            self.rewind_pending = pending;
        }
    }

    fn provider_agent(&self) -> Option<&Value> {
        self.provider_events
            .back()
            .map(|event| &event["agent"])
            .or_else(|| self.provider_state.as_ref().map(|state| &state["agent"]))
    }

    pub(super) fn provider_title(&self) -> Option<&str> {
        self.provider_agent()?["title"].as_str()
    }

    /// Whether the Host's agent needs attention, as its latest state reported it.
    pub(super) fn provider_requires_attention(&self) -> Option<bool> {
        self.provider_agent()?["requiresAttention"].as_bool()
    }

    pub(super) fn running_since(&self) -> Option<i64> {
        if self.navigation_state() != AgentTurnState::Running {
            return None;
        }
        let active = &self.provider_agent()?["activeTurn"];
        if active["turnId"].as_str()? != self.turn_id.as_deref()? {
            return None;
        }
        active["startedAt"]
            .as_str()?
            .parse::<jiff::Timestamp>()
            .ok()
            .map(|time| time.as_millisecond())
    }

    pub(super) fn navigation_state(&self) -> AgentTurnState {
        if self.history_unavailable() || self.host_update_required {
            return AgentTurnState::Unavailable;
        }
        if self.recovery_pending {
            return AgentTurnState::Recovering;
        }
        match self.state {
            AgentTurnState::Running | AgentTurnState::Recovering => self.state,
            _ => self.last_outcome.unwrap_or(self.state),
        }
    }

    /// Whether the Pane waits for its session to come back and is retried until it does: it is
    /// recovering or its runtime ended, short of lost history. A Pane an incompatible Agent Host
    /// holds waits for that Host to let go of it instead.
    pub(super) fn recovering(&self) -> bool {
        !self.host_update_required
            && !self.history_unavailable()
            && (self.recovery_pending || self.state == AgentTurnState::Unavailable)
    }

    pub(super) fn history_unavailable(&self) -> bool {
        self.recovery_block.is_some()
    }

    /// Why the Pane cannot take input, as its sentence when it is one of the Host's: shown to the
    /// one device that asks, in its language.
    pub(super) fn blocked_reason(&self) -> Option<crate::error::Message> {
        let metadata = &self.metadata;
        match (&metadata.blocked_reason_text, &metadata.blocked_reason) {
            (Some(said), _) => Some(crate::error::Message::Said(said.clone())),
            (None, reason) => reason.clone().map(crate::error::Message::Words),
        }
    }

    pub(super) fn block_recovery(&mut self, block: RecoveryBlock) {
        self.recovery_retries = RecoveryRetries::default();
        self.recovery_pending = false;
        self.host_update_required = false;
        self.state = AgentTurnState::Unavailable;
        let reason = block.reason();
        self.metadata
            .set_blocked_reason(Some((reason.to_string(), reason.text().cloned())));
        self.recovery_block = Some(block);
    }

    /// What recovery decides for the Pane; a change in it is replayed to the Server.
    pub(super) fn recovery_status(
        &self,
    ) -> (
        AgentTurnState,
        bool,
        bool,
        bool,
        Option<AgentPaneHostUpdate>,
    ) {
        (
            self.navigation_state(),
            self.recovery_pending,
            self.host_update_required,
            self.history_unavailable(),
            self.host_update.clone(),
        )
    }

    /// Recomputes whether this Root Agent Pane runs on an outdated Agent Host generation.
    /// Returns `true` when the reported `host_update` payload changed.
    pub(super) fn refresh_host_update(
        &mut self,
        current_generation: u16,
        target_generation: u16,
    ) -> bool {
        let next = if self.projection_parent.is_some() {
            None
        } else if let Some(generation) = self.host_generation {
            if !self.host_update_required && generation >= target_generation {
                None
            } else {
                let compatible = !self.host_update_required
                    && generation >= crate::agent_host::COMPATIBLE_GENERATION;
                let can_move = if self.host_update_required {
                    current_generation >= crate::agent_host::COMPATIBLE_GENERATION
                } else {
                    current_generation > generation
                };
                let resumable = matches!(self.provider.as_str(), "claude" | "codex")
                    || self.reports_resumable();
                Some(AgentPaneHostUpdate {
                    generation,
                    target_generation,
                    compatible,
                    can_move,
                    resumable,
                })
            }
        } else {
            None
        };
        if self.host_update == next {
            return false;
        }
        self.host_update = next;
        true
    }

    pub(super) fn record_outcome(
        &mut self,
        state: AgentTurnState,
        turn_id: Option<String>,
        completed_at: Option<i64>,
    ) {
        if self.last_outcome_turn_id != turn_id || self.last_outcome_completed_at.is_none() {
            self.last_outcome_completed_at = completed_at;
        }
        self.last_outcome = Some(state);
        self.last_outcome_turn_id = turn_id;
    }

    pub(super) fn navigation_turn_id(&self) -> Option<String> {
        match self.state {
            AgentTurnState::Running | AgentTurnState::Recovering => self.turn_id.clone(),
            _ => self
                .last_outcome_turn_id
                .clone()
                .or_else(|| self.turn_id.clone()),
        }
    }

    pub(super) fn pending_question(&self) -> Option<AgentPendingQuestion> {
        if self.state != AgentTurnState::Running {
            return None;
        }
        let turn = self.turn_id.as_deref()?;
        let mut requests = self
            .pending
            .iter()
            .filter_map(|id| self.items.get(id))
            .filter(|item| item.turn_id == turn && item.status == AgentItemStatus::Pending)
            .peekable();
        requests.peek()?;
        Some(AgentPendingQuestion {
            since: requests.filter_map(|item| item.requested_at).min(),
        })
    }

    /// The Pane's status as navigation shows it.
    pub(super) fn status_snapshot(&mut self, pane_id: PaneId) -> AgentDaemonMessage {
        self.sequence += 1;
        let state = self.navigation_state();
        AgentDaemonMessage::StatusSnapshot {
            pane_id,
            stream_epoch: self.epoch,
            runtime_sequence: self.sequence,
            turn_id: self.navigation_turn_id(),
            running_since: self.running_since(),
            state,
            completed_at: self
                .last_outcome
                .filter(|outcome| *outcome == state)
                .and(self.last_outcome_completed_at),
            pending_question: if state == AgentTurnState::Running {
                self.pending_question()
            } else {
                None
            },
            background_tasks: self.background_tasks.clone(),
            host_update: self.host_update.clone(),
        }
    }

    /// Replaces the provider's background work with the set a Host report carries; says whether
    /// it changed.
    pub(super) fn update_background_tasks(&mut self, report: &Value) -> bool {
        let Some(tasks) = background_tasks(report) else {
            return false;
        };
        if tasks == self.background_tasks {
            return false;
        }
        self.background_tasks = tasks;
        true
    }

    pub(super) fn notification_replay(&mut self, pane_id: PaneId) -> Vec<AgentDaemonMessage> {
        let turn = self.navigation_turn_id();
        let mut messages = Vec::new();
        // Recover answers missed while the global relay was offline, before the status
        // snapshot can create a completion notification on the Server.
        for item in self
            .order
            .iter()
            .filter_map(|id| self.items.get(id))
            .filter(|item| {
                item.kind == AgentItemKind::FinalAnswer
                    && item.status == AgentItemStatus::Completed
                    && item.delivery.is_none()
                    && Some(&item.turn_id) == turn.as_ref()
            })
        {
            self.sequence += 1;
            messages.push(AgentDaemonMessage::ItemUpsert {
                pane_id,
                stream_epoch: self.epoch,
                runtime_sequence: self.sequence,
                item: item.clone(),
            });
        }
        messages.push(self.status_snapshot(pane_id));
        // The Server keys attentions, so replaying them after a reconnect sends nothing twice.
        let attentions: Vec<_> = self
            .attention
            .iter()
            .chain(self.permission_attentions.values())
            .cloned()
            .collect();
        for attention in attentions {
            messages.push(attention.message(pane_id, self));
        }
        // A clear the relay missed while offline still reads what the Server shows.
        if self.host_attention
            && self.attention.is_none()
            && self.provider_requires_attention() == Some(false)
        {
            self.sequence += 1;
            messages.push(AgentDaemonMessage::AttentionCleared {
                pane_id,
                stream_epoch: self.epoch,
                runtime_sequence: self.sequence,
            });
        }
        messages
    }

    pub(super) fn durable_preferences(&self) -> db::AgentRuntimePreferences {
        db::AgentRuntimePreferences {
            last_outcome: self.last_outcome,
            last_outcome_turn_id: self.last_outcome_turn_id.clone(),
            last_outcome_completed_at: self.last_outcome_completed_at,
            cwd: self.cwd.clone(),
            native_session_id: (!self.thread_id.starts_with(PENDING_PROVIDER_SESSION_PREFIX))
                .then(|| self.thread_id.clone()),
            attention: self
                .attention
                .as_ref()
                .and_then(|attention| serde_json::to_value(attention).ok()),
            settings: self.settings.clone(),
            completed_turns: self.completed_turns,
            recovery_block: self.recorded_recovery_block.clone(),
        }
    }
}

#[derive(Clone)]
pub(super) struct OperationResult {
    pub(super) accepted: bool,
    pub(super) code: String,
    /// The kind of refusal a page acts on, beside `code`'s words.
    pub(super) refusal: Option<stoa_protocol::AgentCommandRefusal>,
}

impl OperationResult {
    /// Done, or refused for a reason `code` names.
    pub(super) fn new(accepted: bool, code: impl Into<String>) -> Self {
        Self {
            accepted,
            code: code.into(),
            refusal: None,
        }
    }

    /// Refused because the command failed, in the words of whoever asked.
    pub(super) fn failed(error: &DaemonError) -> Self {
        Self {
            accepted: false,
            code: error.user_message(),
            refusal: matches!(error, DaemonError::UnsupportedRequest { .. })
                .then_some(stoa_protocol::AgentCommandRefusal::UnsupportedRequest),
        }
    }
}

#[derive(Default)]
pub(super) struct OperationDedupe {
    order: VecDeque<Uuid>,
    results: HashMap<Uuid, OperationResult>,
}

impl OperationDedupe {
    pub(super) fn get(&self, operation_id: Uuid) -> Option<OperationResult> {
        self.results.get(&operation_id).cloned()
    }

    pub(super) fn insert(&mut self, operation_id: Uuid, result: OperationResult) {
        if self.results.contains_key(&operation_id) {
            return;
        }
        self.order.push_back(operation_id);
        self.results.insert(operation_id, result);
        while self.order.len() > DEDUPE_OPERATIONS {
            if let Some(id) = self.order.pop_front() {
                self.results.remove(&id);
            }
        }
    }
}

impl AgentManager {
    pub async fn cwd(&self, pane_id: PaneId) -> Option<PathBuf> {
        self.runtimes
            .lock()
            .await
            .get(&pane_id)
            .and_then(|runtime| runtime.cwd.as_deref())
            .map(PathBuf::from)
    }

    /// Working directories of Root Agent Panes for closed-item capture, preferring the live
    /// runtime and falling back to durable preferences when the Pane is not loaded yet.
    pub async fn recovery_contexts(&self, pane_ids: &[PaneId]) -> BTreeMap<PaneId, String> {
        let mut contexts = BTreeMap::new();
        let mut missing = Vec::new();
        {
            let runtimes = self.runtimes.lock().await;
            for &pane_id in pane_ids {
                if let Some(cwd) = runtimes
                    .get(&pane_id)
                    .and_then(|runtime| runtime.projection_parent.is_none().then_some(&runtime.cwd))
                    .and_then(Option::as_deref)
                    .filter(|path| !path.is_empty() && path.len() <= 4096 && !path.contains('\0'))
                {
                    contexts.insert(pane_id, cwd.to_owned());
                } else {
                    missing.push(pane_id);
                }
            }
        }
        for pane_id in missing {
            if let Ok(Some(preferences)) =
                db::load_agent_runtime_preferences(&self.pool, pane_id).await
                && let Some(cwd) = preferences
                    .cwd
                    .filter(|path| !path.is_empty() && path.len() <= 4096 && !path.contains('\0'))
            {
                contexts.insert(pane_id, cwd);
            }
        }
        contexts
    }

    pub(crate) async fn replay_statuses(&self) -> Vec<AgentDaemonMessage> {
        self.runtimes
            .lock()
            .await
            .iter_mut()
            .flat_map(|(pane_id, runtime)| runtime.notification_replay(*pane_id))
            .collect()
    }

    pub(crate) async fn replay_statuses_for(&self, panes: &[PaneId]) -> Vec<AgentDaemonMessage> {
        let mut runtimes = self.runtimes.lock().await;
        panes
            .iter()
            .flat_map(|pane_id| {
                runtimes
                    .get_mut(pane_id)
                    .map(|runtime| runtime.notification_replay(*pane_id))
                    .unwrap_or_default()
            })
            .collect()
    }

    pub(super) async fn persist_runtime_preferences(&self, pane_id: PaneId) -> DaemonResult<()> {
        let preferences = self
            .runtimes
            .lock()
            .await
            .get(&pane_id)
            .map(AgentRuntime::durable_preferences)
            .ok_or_else(unknown_pane)?;
        db::save_agent_runtime_preferences(&self.pool, pane_id, &preferences).await
    }

    pub(super) async fn persist_runtime_preferences_value(
        &self,
        pane_id: PaneId,
        runtime: &AgentRuntime,
    ) {
        if let Err(error) =
            db::save_agent_runtime_preferences(&self.pool, pane_id, &runtime.durable_preferences())
                .await
        {
            tracing::error!(%error, %pane_id, "Agent runtime preferences could not be persisted");
        }
    }

    pub(super) async fn insert_runtime(
        &self,
        pane_id: PaneId,
        provider: String,
        thread_id: String,
    ) {
        self.insert_runtime_with_recovery(pane_id, provider, thread_id, false)
            .await;
    }

    pub(super) async fn insert_runtime_with_recovery(
        &self,
        pane_id: PaneId,
        provider: String,
        thread_id: String,
        recovering: bool,
    ) {
        let mut runtime = AgentRuntime {
            unsaved_texts: HashSet::new(),
            projection_parent: None,
            title_share: None,
            name_offer: None,
            keeps_no_name: false,
            host_attention: false,
            attention: None,
            permission_attentions: BTreeMap::new(),
            settings: None,
            provider_state: None,
            snapshot_transfer: None,
            provider_events: VecDeque::new(),
            provider_epoch: String::new(),
            provider_sequence: 0,
            provider: provider.clone(),
            thread_id: thread_id.clone(),
            origin: None,
            epoch: Uuid::now_v7(),
            sequence: 0,
            state: if recovering {
                AgentTurnState::Recovering
            } else {
                AgentTurnState::Idle
            },
            turn_id: None,
            order: Vec::new(),
            items: BTreeMap::new(),
            item_bytes: 0,
            item_sizes: HashMap::new(),
            pending: HashSet::new(),
            history_complete: !recovering,
            recovery_pending: recovering,
            recovery_retries: RecoveryRetries::default(),
            host_update_required: false,
            host_generation: None,
            host_update: None,
            recovery_block: None,
            recorded_recovery_block: None,
            attachments: HashSet::new(),
            attachment_sequences: HashMap::new(),
            operations: OperationDedupe::default(),
            subagents: BTreeMap::new(),
            cwd: None,
            metadata: AgentRuntimeMetadata {
                provider: provider.clone(),
                ..AgentRuntimeMetadata::default()
            },
            last_outcome: None,
            last_outcome_turn_id: None,
            last_outcome_completed_at: None,
            completed_turns: 0,
            background_tasks: Vec::new(),
            native_title: None,
            native_title_named: None,
            title_moved: false,
            rewind_pending: false,
        };
        if let Ok(Some(preferences)) = db::load_agent_runtime_preferences(&self.pool, pane_id).await
        {
            if recovering
                && runtime
                    .thread_id
                    .starts_with(PENDING_PROVIDER_SESSION_PREFIX)
                && let Some(native_id) = preferences.native_session_id
            {
                runtime.thread_id = native_id;
            }
            runtime.last_outcome = preferences.last_outcome;
            runtime.last_outcome_turn_id = preferences.last_outcome_turn_id;
            runtime.last_outcome_completed_at = preferences.last_outcome_completed_at;
            runtime.completed_turns = preferences.completed_turns;
            runtime.cwd = runtime.cwd.take().or(preferences.cwd);
            runtime.attention = preferences
                .attention
                .and_then(|value| serde_json::from_value(value).ok());
            runtime.settings = preferences.settings;
            runtime.recorded_recovery_block = preferences.recovery_block;
            if recovering && let Some(block) = runtime.recorded_recovery_block.clone() {
                runtime.block_recovery(RecoveryBlock::from_preferences(block));
            }
        }
        if !provider.starts_with("stoa:subagent:") {
            self.thread_panes
                .lock()
                .await
                .insert(runtime.thread_id.clone(), pane_id);
        }
        self.runtimes.lock().await.insert(pane_id, runtime);
    }

    pub(super) fn emit_runtime_metadata(&self, pane_id: PaneId, runtime: &mut AgentRuntime) {
        runtime.sequence += 1;
        self.emit(AgentDaemonMessage::RuntimeMetadataUpdated {
            pane_id,
            stream_epoch: runtime.epoch,
            runtime_sequence: runtime.sequence,
            metadata: Box::new(runtime.metadata.clone()),
        });
    }
}

/// At most this much of a provider's background work reaches every client's navigation.
const MAX_BACKGROUND_TASKS: usize = 20;
const MAX_BACKGROUND_TASK_DESCRIPTION_CHARS: usize = 200;

/// The background work a Host report carries, or `None` when it carries no set.
fn background_tasks(report: &Value) -> Option<Vec<AgentBackgroundTask>> {
    let tasks = report["backgroundTasks"].as_array()?;
    Some(
        tasks
            .iter()
            .filter_map(|task| {
                Some(AgentBackgroundTask {
                    id: task["id"].as_str()?.into(),
                    kind: task["kind"].as_str().unwrap_or_default().into(),
                    description: task["description"]
                        .as_str()
                        .unwrap_or_default()
                        .chars()
                        .take(MAX_BACKGROUND_TASK_DESCRIPTION_CHARS)
                        .collect(),
                })
            })
            .take(MAX_BACKGROUND_TASKS)
            .collect(),
    )
}

pub(super) fn snapshot(runtime: &AgentRuntime) -> AgentRuntimeSnapshot {
    let mut start = runtime.order.len();
    let mut bytes = 0usize;
    for (count, index) in (0..runtime.order.len()).rev().enumerate() {
        let id = &runtime.order[index];
        let item_bytes = runtime.item_sizes.get(id).copied().unwrap_or_default();
        if count > 0
            && (count >= SNAPSHOT_MAX_ITEMS
                || bytes.saturating_add(item_bytes) > SNAPSHOT_MAX_ITEM_BYTES)
        {
            break;
        }
        start = index;
        bytes = bytes.saturating_add(item_bytes);
    }
    AgentRuntimeSnapshot {
        provider_state: runtime.provider_state.as_deref().cloned().map(|mut value| {
            value["events"] = json!(runtime.provider_events);
            value
        }),
        stream_epoch: runtime.epoch,
        runtime_sequence: runtime.sequence,
        turn_id: runtime.turn_id.clone(),
        state: if runtime.history_unavailable() || runtime.host_update_required {
            AgentTurnState::Unavailable
        } else if runtime.recovery_pending {
            AgentTurnState::Recovering
        } else {
            runtime.state
        },
        // Unanswered requests ride along even when the tail no longer reaches them; the
        // client's attention dock is the only place they can be answered.
        items: runtime.order[..start]
            .iter()
            .filter(|id| runtime.pending.contains(*id))
            .chain(&runtime.order[start..])
            .filter_map(|id| runtime.items.get(id).cloned())
            .collect(),
        history_complete: !runtime.recovery_pending && start == 0 && runtime.history_complete,
        metadata: runtime.metadata.clone(),
        // The Attach handler fills these from the Pane's stored messages.
        message_images: Vec::new(),
    }
}

pub(super) fn upsert(runtime: &mut AgentRuntime, item: AgentTimelineItem) {
    let mut item = item;
    if item.delivery == Some(stoa_protocol::AgentMessageDelivery::Async)
        && item.status == AgentItemStatus::Pending
        && let Some(previous) = runtime.items.get(&item.id)
        && previous.delivery == item.delivery
        && previous.status != AgentItemStatus::Pending
    {
        item.status = previous.status;
        item.resolution.clone_from(&previous.resolution);
    }
    if item.kind == AgentItemKind::UserMessage
        && let Some(previous) = runtime.items.get(&item.id)
    {
        // Codex emits both started and completed forms of the same user item. The
        // provider payload does not include Stoa's attachment descriptors, so a
        // later completed event must not erase metadata added after turn/start.
        if item.attachments.is_empty() {
            item.attachments.clone_from(&previous.attachments);
        }
        if item.context.is_empty() {
            item.context.clone_from(&previous.context);
        }
    }
    if !runtime.items.contains_key(&item.id) {
        runtime.order.push(item.id.clone());
    }
    if super::search::searched(&item) {
        runtime.unsaved_texts.insert(item.id.clone());
    }
    let item_bytes = serde_json::to_vec(&item).map_or(MAX_ITEMS_BYTES, |bytes| bytes.len());
    if let Some(previous_bytes) = runtime.item_sizes.insert(item.id.clone(), item_bytes) {
        runtime.item_bytes = runtime.item_bytes.saturating_sub(previous_bytes);
    }
    runtime.items.insert(item.id.clone(), item);
    runtime.item_bytes = runtime.item_bytes.saturating_add(item_bytes);
    while runtime.order.len() > MAX_ITEMS || runtime.item_bytes > MAX_ITEMS_BYTES {
        // Evicting an unanswered request would leave its provider call with no way to answer.
        let Some(oldest) = runtime
            .order
            .iter()
            .position(|id| !runtime.pending.contains(id))
        else {
            break;
        };
        let id = runtime.order.remove(oldest);
        runtime.unsaved_texts.remove(&id);
        if runtime.items.remove(&id).is_some() {
            runtime.item_bytes = runtime
                .item_bytes
                .saturating_sub(runtime.item_sizes.remove(&id).unwrap_or_default());
        }
    }
}

pub(super) fn empty_timeline_item() -> AgentTimelineItem {
    AgentTimelineItem {
        requested_at: None,
        delivery: None,
        id: String::new(),
        turn_id: String::new(),
        kind: AgentItemKind::Progress,
        status: AgentItemStatus::Completed,
        title: None,
        text: None,
        detail: None,
        cwd: None,
        duration_ms: None,
        started_at_ms: None,
        auto_deny_at_ms: None,
        exit_code: None,
        files: Vec::new(),
        content: Vec::new(),
        questions: Vec::new(),
        decisions: Vec::new(),
        truncated: false,
        attachments: Vec::new(),
        context: Vec::new(),
        steps: Vec::new(),
        resolution: None,
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::test_manager;
    use super::*;

    #[tokio::test]
    async fn reconnect_replays_exact_final_answer_before_completion_status() {
        let manager = test_manager().await;
        let pane = PaneId::new();
        manager
            .insert_runtime(pane, "codex".into(), "thread-1".into())
            .await;
        let mut runtimes = manager.runtimes.lock().await;
        let runtime = runtimes.get_mut(&pane).unwrap();
        runtime.state = AgentTurnState::Idle;
        runtime.last_outcome = Some(AgentTurnState::Completed);
        runtime.last_outcome_turn_id = Some("turn-done".into());
        for (id, turn, kind) in [
            ("old", "old-turn", "finalAnswer"),
            ("tool", "turn-done", "tool"),
            ("answer", "turn-done", "finalAnswer"),
        ] {
            runtime.order.push(id.into());
            runtime.items.insert(
                id.into(),
                serde_json::from_value(json!({
                    "id":id,"turnId":turn,"kind":kind,"status":"completed","text":"실제 응답"
                }))
                .unwrap(),
            );
        }
        let messages = runtime.notification_replay(pane);
        assert_eq!(messages.len(), 2);
        assert!(
            matches!(&messages[0], AgentDaemonMessage::ItemUpsert { item, runtime_sequence: 1, .. } if item.id == "answer")
        );
        assert!(matches!(
            &messages[1],
            AgentDaemonMessage::StatusSnapshot {
                state: AgentTurnState::Completed,
                runtime_sequence: 2,
                ..
            }
        ));
        assert_eq!(runtime.navigation_state(), AgentTurnState::Completed);
        let replay = runtime.notification_replay(pane);
        assert!(matches!(
            &replay[0],
            AgentDaemonMessage::ItemUpsert {
                runtime_sequence: 3,
                ..
            }
        ));
    }

    #[tokio::test]
    async fn reconnect_replays_a_provider_attention_clear_the_relay_missed() {
        let manager = test_manager().await;
        let pane = PaneId::new();
        manager
            .insert_runtime(pane, "claude".into(), "thread-1".into())
            .await;
        let mut runtimes = manager.runtimes.lock().await;
        let runtime = runtimes.get_mut(&pane).unwrap();
        runtime.state = AgentTurnState::Idle;
        runtime.last_outcome = Some(AgentTurnState::Completed);
        runtime.host_attention = true;
        runtime.provider_state = Some(Arc::new(json!({"agent": {"requiresAttention": false}})));
        let cleared = |messages: &[AgentDaemonMessage]| {
            messages
                .iter()
                .any(|message| matches!(message, AgentDaemonMessage::AttentionCleared { .. }))
        };
        assert!(cleared(&runtime.notification_replay(pane)));
        // An uncleared attention replays instead, and an unknown the Host state proves no clear.
        runtime
            .provider_events
            .push_back(json!({"agent": {"requiresAttention": true}}));
        assert!(!cleared(&runtime.notification_replay(pane)));
        runtime.provider_events.clear();
        runtime.provider_state = None;
        assert!(!cleared(&runtime.notification_replay(pane)));
        runtime.provider_state = Some(Arc::new(json!({"agent": {"requiresAttention": false}})));
        runtime.host_attention = false;
        assert!(!cleared(&runtime.notification_replay(pane)));
    }

    #[tokio::test]
    async fn reconnect_replays_pending_synchronous_question_for_navigation() {
        let manager = test_manager().await;
        let pane = PaneId::new();
        manager
            .insert_runtime(pane, "codex".into(), "thread-1".into())
            .await;
        let mut runtimes = manager.runtimes.lock().await;
        let runtime = runtimes.get_mut(&pane).unwrap();
        runtime.state = AgentTurnState::Running;
        runtime.turn_id = Some("turn-live".into());
        runtime.pending.insert("ask".into());
        runtime.items.insert(
            "ask".into(),
            serde_json::from_value(json!({
                "id": "ask", "turnId": "turn-live", "kind": "question", "status": "pending",
                "requestedAt": 123
            }))
            .unwrap(),
        );
        let replay = runtime.notification_replay(pane);
        assert!(matches!(
            &replay[..],
            [AgentDaemonMessage::StatusSnapshot {
                state: AgentTurnState::Running,
                pending_question: Some(AgentPendingQuestion { since: Some(123) }),
                ..
            }]
        ));
    }

    #[test]
    fn operation_results_are_replayed_and_bounded() {
        let mut dedupe = OperationDedupe::default();
        let first = Uuid::now_v7();
        dedupe.insert(first, OperationResult::new(true, "accepted"));
        assert!(dedupe.get(first).unwrap().accepted);
        for _ in 0..DEDUPE_OPERATIONS {
            dedupe.insert(Uuid::now_v7(), OperationResult::new(false, "duplicate"));
        }
        assert!(dedupe.get(first).is_none());
        assert_eq!(dedupe.results.len(), DEDUPE_OPERATIONS);
    }

    #[tokio::test]
    async fn timeline_memory_is_bounded_by_serialized_bytes() {
        let manager = test_manager().await;
        let pane_id = PaneId::new();
        manager
            .insert_runtime(pane_id, "codex".into(), "thread-memory".into())
            .await;
        let mut runtimes = manager.runtimes.lock().await;
        let runtime = runtimes.get_mut(&pane_id).unwrap();
        for index in 0..32 {
            let item = serde_json::from_value(json!({
                "id":format!("item-{index}"),
                "turnId":format!("turn-{index}"),
                "kind":"finalAnswer",
                "status":"completed",
                "text":"x".repeat(900_000)
            }))
            .unwrap();
            upsert(runtime, item);
        }
        assert!(runtime.item_bytes <= MAX_ITEMS_BYTES);
        assert!(runtime.items.len() < 32);
        assert_eq!(runtime.items.len(), runtime.order.len());
    }

    #[tokio::test]
    async fn snapshot_tail_is_bounded_by_serialized_item_bytes() {
        let manager = test_manager().await;
        let pane_id = PaneId::new();
        manager
            .insert_runtime(pane_id, "codex".into(), "thread-byte-tail".into())
            .await;
        let mut runtimes = manager.runtimes.lock().await;
        let runtime = runtimes.get_mut(&pane_id).unwrap();
        for index in 0..10 {
            upsert(
                runtime,
                serde_json::from_value(json!({
                    "id":format!("large-{index}"),
                    "turnId":format!("turn-{index}"),
                    "kind":"finalAnswer",
                    "status":"completed",
                    "text":"x".repeat(450_000)
                }))
                .unwrap(),
            );
        }
        let snapshot = snapshot(runtime);
        let item_bytes = snapshot
            .items
            .iter()
            .map(|item| serde_json::to_vec(item).unwrap().len())
            .sum::<usize>();
        assert!(snapshot.items.len() < 10);
        assert!(item_bytes <= SNAPSHOT_MAX_ITEM_BYTES);
    }
}
