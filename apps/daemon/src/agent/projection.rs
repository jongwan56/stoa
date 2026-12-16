//! Stoa's delivery/notification projection of the upstream provider stream.
//! Conversation interpretation and rendering remain the Host data throughout.
use super::*;

impl AgentManager {
    pub(super) async fn insert_projection(
        &self,
        pane: PaneId,
        parent: PaneId,
        provider: &str,
        child: &str,
    ) {
        if self.runtimes.lock().await.contains_key(&pane) {
            return;
        }
        self.insert_runtime(pane, format!("stoa:subagent:{provider}"), child.into())
            .await;
        if let Some(runtime) = self.runtimes.lock().await.get_mut(&pane) {
            runtime.projection_parent = Some(parent);
            runtime.metadata.provider = provider.into();
        }
        // A projection never owns or resumes the child's native process.
    }

    pub(super) async fn refresh_provider_snapshot(&self, pane_id: PaneId) -> DaemonResult<()> {
        let snapshot = self
            .call_hosted_session(pane_id, "snapshot", json!([]))
            .await?;
        self.install_provider_snapshot(pane_id, snapshot).await
    }

    pub(super) async fn install_provider_snapshot(
        &self,
        pane_id: PaneId,
        mut value: Value,
    ) -> DaemonResult<()> {
        if !value["timeline"]["rows"].is_array() || !value["sequence"].is_u64() {
            return Err(DaemonError::configuration("Invalid provider snapshot"));
        }
        let mut runtimes = self.runtimes.lock().await;
        let runtime = runtimes.get_mut(&pane_id).ok_or_else(unknown_pane)?;
        let waited = runtime.recovering() || runtime.host_update_required;
        let previous_question = runtime.pending_question();
        let prev_completed_turns = runtime.completed_turns;
        let prev_outcome_turn_id = runtime.last_outcome_turn_id.clone();
        let prev_outcome = runtime.last_outcome;
        let prev_completed_at = runtime.last_outcome_completed_at;
        let mut background_changed = false;
        let mut missed_completion_recovered = false;
        let mut outcome_changed = false;
        let epoch = value["timeline"]["epoch"].as_str().unwrap_or_default();
        let sequence = value["sequence"].as_u64().unwrap_or_default();
        self.bind_provider_session(pane_id, runtime, &value).await;
        let same_epoch = runtime.provider_epoch == epoch;
        let mut settings_changed = false;
        runtime.host_attention = value["workspaceFeatures"]["agentAttention"] == true;
        // A Host that restarted lost the Host's attention the user had not cleared yet.
        let restore = runtime
            .attention
            .as_ref()
            .filter(|attention| {
                !same_epoch
                    && runtime.host_attention
                    && value["agent"]["requiresAttention"] != true
                    && value["lifecycle"] != "running"
                    && matches!(
                        attention.reason,
                        AgentAttentionReason::Finished | AgentAttentionReason::Response
                    )
            })
            .cloned();
        if !same_epoch || sequence >= runtime.provider_sequence {
            runtime.provider_epoch = epoch.into();
            runtime.provider_sequence = sequence;
            let active = value["lifecycle"] == "running";
            runtime.state = if active {
                AgentTurnState::Running
            } else {
                AgentTurnState::Idle
            };
            runtime.turn_id = value["turnId"]
                .as_str()
                .map(str::to_owned)
                .or(runtime.turn_id.take());
            let replayed_completions = value["replayedCompletedTurns"].as_u64().unwrap_or(0);
            let host_completed_turns = value["completedTurns"].as_u64();
            let reported_outcome = &value["lastOutcome"];
            if let Some(outcome) = outcome(reported_outcome) {
                // Older ACP interpreters assigned a random ID to a live prompt. When rebuilding
                // that same outcome from the raw stream, keep the already published identity.
                // A completion the Host reports as new still has its own identity.
                let known_replay = reported_outcome["replayed"] == true
                    && replayed_completions == 0
                    && host_completed_turns.is_some_and(|count| count <= prev_completed_turns)
                    && prev_outcome_turn_id.is_some();
                if !known_replay {
                    runtime.record_outcome(
                        outcome,
                        reported_outcome["turnId"].as_str().map(str::to_owned),
                        reported_outcome["completedAt"].as_i64(),
                    );
                }
                if let (Some(turn), Some(text)) = (
                    runtime.last_outcome_turn_id.clone(),
                    value["completionText"].as_str(),
                ) {
                    upsert(
                        runtime,
                        AgentTimelineItem {
                            id: format!("stoa-answer:{turn}"),
                            turn_id: turn,
                            kind: AgentItemKind::FinalAnswer,
                            text: Some(text.into()),
                            ..empty_timeline_item()
                        },
                    );
                }
            }
            if replayed_completions > 0 {
                runtime.completed_turns = runtime
                    .completed_turns
                    .saturating_add(replayed_completions)
                    .max(host_completed_turns.unwrap_or(0));
            } else if let Some(host_turns) = host_completed_turns {
                runtime.completed_turns = runtime.completed_turns.max(host_turns);
            } else if waited
                && !active
                && runtime.last_outcome_turn_id.is_some()
                && runtime.last_outcome_turn_id != prev_outcome_turn_id
            {
                // Older compatible Agent Host without `completedTurns` / `replayedCompletedTurns`:
                // a new terminal outcome turn ID after recovery proves a turn finished while away.
                runtime.completed_turns = runtime.completed_turns.saturating_add(1);
            }
            missed_completion_recovered = waited
                && !active
                && if host_completed_turns.is_some() {
                    replayed_completions > 0
                } else {
                    runtime.completed_turns > prev_completed_turns
                };
            outcome_changed = runtime.completed_turns != prev_completed_turns
                || runtime.last_outcome_turn_id != prev_outcome_turn_id
                || runtime.last_outcome != prev_outcome
                || runtime.last_outcome_completed_at != prev_completed_at;
            for id in &runtime.pending {
                if let Some(item) = runtime.items.get_mut(id) {
                    item.status = AgentItemStatus::Completed;
                }
            }
            runtime.pending.clear();
            for request in value["pendingPermissions"].as_array().into_iter().flatten() {
                project_permission(runtime, request);
            }
            let pending = value["pendingPermissions"].as_array();
            runtime.permission_attentions.retain(|id, _| {
                pending.is_some_and(|requests| requests.iter().any(|request| request["id"] == *id))
            });
            for row in value["timeline"]["rows"].as_array().into_iter().flatten() {
                if let Some(item) = project_message(row) {
                    upsert(runtime, item);
                }
            }
            runtime.subagents.clear();
            for descriptor in value["subagents"].as_array().into_iter().flatten() {
                project_subagent(runtime, descriptor);
            }
            settings_changed = settings::track_settings(runtime, &value["agent"]);
            runtime.update_native_title(&value["agent"]);
            runtime.update_rewind_pending(&value["agent"]);
            background_changed = runtime.update_background_tasks(&value);
            if background_changed {
                self.background_changed();
            }
        }
        let retained = runtime
            .provider_events
            .iter()
            .filter(|event| {
                event["epoch"] == value["timeline"]["epoch"]
                    && event["sequence"].as_u64().unwrap_or_default() > sequence
            })
            .cloned()
            .collect::<Vec<_>>();
        runtime.provider_events = retained.clone().into();
        value["events"] = json!(retained);
        runtime.snapshot_transfer = None;
        runtime.provider_state = Some(Arc::new(value));
        runtime.history_complete = true;
        runtime.recovery_pending = false;
        runtime.host_update_required = false;
        let host_update_changed = self.refresh_runtime_host_update(runtime);
        // The snapshot that ends a Pane's wait replays its status, whichever path recovered it;
        // otherwise a background or Host generation change missed live shows now.
        if waited && !runtime.recovering() {
            for message in runtime.notification_replay(pane_id) {
                self.emit(message);
            }
            if missed_completion_recovered {
                let terminal = runtime.last_outcome.unwrap_or(AgentTurnState::Completed);
                let turn_id = runtime
                    .last_outcome_turn_id
                    .clone()
                    .or_else(|| runtime.turn_id.clone());
                runtime.sequence += 1;
                self.emit(AgentDaemonMessage::TurnState {
                    pane_id,
                    stream_epoch: runtime.epoch,
                    runtime_sequence: runtime.sequence,
                    running_since: None,
                    turn_id,
                    state: terminal,
                    completed_at: runtime.last_outcome_completed_at,
                });
            }
        } else if (background_changed
            || host_update_changed
            || previous_question != runtime.pending_question())
            && !runtime.recovering()
        {
            let message = runtime.status_snapshot(pane_id);
            self.emit(message);
        }
        if settings_changed || outcome_changed {
            self.persist_runtime_preferences_value(pane_id, runtime)
                .await;
        }
        drop(runtimes);
        if let Some(saved) = restore
            && let Err(error) =
                Box::pin(self.call_hosted_session(pane_id, "restoreAttention", json!([saved])))
                    .await
        {
            tracing::debug!(%error, %pane_id, "the Host attention could not be restored");
        }
        Ok(())
    }

    pub(super) async fn bind_provider_session(
        &self,
        pane: PaneId,
        runtime: &mut AgentRuntime,
        value: &Value,
    ) {
        if let Some(id) = value["sessionId"].as_str().filter(|id| !id.is_empty())
            && id != runtime.thread_id
        {
            let mut identities = self.thread_panes.lock().await;
            identities.remove(&runtime.thread_id);
            identities.insert(id.into(), pane);
            let was_pending = runtime
                .thread_id
                .starts_with(stoa_domain::PENDING_PROVIDER_SESSION_PREFIX);
            runtime.thread_id = id.into();
            // The session's texts are kept under its native ID, known only now.
            runtime.unsaved_texts = runtime
                .items
                .values()
                .filter(|item| super::search::searched(item))
                .map(|item| item.id.clone())
                .collect();
            drop(identities);
            self.persist_runtime_preferences_value(pane, runtime).await;
            // The Server still shows the pending identity the Pane was published with. A draft
            // not yet published records the native one itself.
            if was_pending
                && !id.starts_with(stoa_domain::PENDING_PROVIDER_SESSION_PREFIX)
                && runtime.projection_parent.is_none()
                && !self.pending_draft_panes.lock().await.contains(&pane)
            {
                self.report_native_session(
                    pane,
                    runtime.provider.clone(),
                    id.into(),
                    runtime.origin.clone(),
                );
            }
        }
    }

    pub(super) async fn consume_provider_event(self: &Arc<Self>, pane_id: PaneId, envelope: Value) {
        let mut runtimes = self.runtimes.lock().await;
        let Some(runtime) = runtimes.get_mut(&pane_id) else {
            return;
        };
        if let Some(error) = envelope["disconnected"].as_str() {
            tracing::warn!(target: "stoa_local::process", %pane_id, error, "The Agent Pane's the Host runtime ended");
            runtime.state = AgentTurnState::Unavailable;
            // Recovery resumes the conversation; the reason is shown until it does.
            let (reason, said) = stoa_protocol::agent_text!("daemonAgents.recovery.reconnecting");
            runtime
                .metadata
                .set_blocked_reason(Some((reason, Some(said))));
            self.emit_runtime_metadata(pane_id, runtime);
            runtime.sequence += 1;
            self.emit(AgentDaemonMessage::TurnState {
                pane_id,
                stream_epoch: runtime.epoch,
                runtime_sequence: runtime.sequence,
                running_since: None,
                turn_id: runtime.turn_id.clone(),
                state: AgentTurnState::Unavailable,
                completed_at: None,
            });
            // Background work ran inside the runtime that ended; recovery replays the empty set.
            if !runtime.background_tasks.is_empty() {
                runtime.background_tasks.clear();
                self.background_changed();
            }
            return;
        }
        let epoch = envelope["epoch"].as_str().unwrap_or_default();
        let sequence = envelope["sequence"].as_u64().unwrap_or_default();
        if runtime.provider_epoch == epoch && sequence <= runtime.provider_sequence {
            return;
        }
        self.bind_provider_session(pane_id, runtime, &envelope)
            .await;
        runtime.provider_epoch = epoch.into();
        runtime.provider_sequence = sequence;
        runtime.provider_events.push_back(envelope.clone());
        while runtime.provider_events.len() > 2048 {
            runtime.provider_events.pop_front();
        }
        runtime.sequence += 1;
        self.emit(AgentDaemonMessage::Provider {
            pane_id,
            stream_epoch: runtime.epoch,
            runtime_sequence: runtime.sequence,
            envelope: envelope.clone(),
        });
        if envelope["processReleased"] == true {
            self.notify_handover();
        }
        let event = &envelope["event"];
        let previous_question = runtime.pending_question();
        let mut durable = true;
        if let Some(item) = envelope.get("row").and_then(project_message) {
            upsert(runtime, item.clone());
            runtime.sequence += 1;
            self.emit(AgentDaemonMessage::ItemUpsert {
                pane_id,
                stream_epoch: runtime.epoch,
                runtime_sequence: runtime.sequence,
                item,
            });
        }
        if let Some(update) = envelope.get("subagent") {
            match update["type"].as_str() {
                Some("upsert") => project_subagent(runtime, &update["subagent"]),
                Some("remove") => {
                    if let Some(id) = update["subagentId"].as_str() {
                        runtime.subagents.remove(id);
                    }
                }
                _ => {}
            }
            // The the Host envelope carries the subagent update to the Web; this projection
            // only lets the Daemon see running subagents (Host replacement waits for them).
        }
        match event["type"].as_str() {
            Some("turn_started") => {
                runtime.state = AgentTurnState::Running;
                runtime.turn_id = event["turnId"].as_str().map(str::to_owned);
                runtime.last_outcome = None;
                runtime.last_outcome_turn_id = None;
                runtime.last_outcome_completed_at = None;
                runtime.sequence += 1;
                self.emit(AgentDaemonMessage::TurnState {
                    pane_id,
                    stream_epoch: runtime.epoch,
                    runtime_sequence: runtime.sequence,
                    running_since: runtime.running_since(),
                    turn_id: runtime.turn_id.clone(),
                    state: runtime.state,
                    completed_at: None,
                });
            }
            Some("turn_completed" | "turn_failed" | "turn_canceled") => {
                let turn = event["turnId"].as_str().map(str::to_owned);
                if let (Some(turn), Some(text)) =
                    (turn.as_deref(), envelope["completionText"].as_str())
                {
                    let item = AgentTimelineItem {
                        id: format!("stoa-answer:{turn}"),
                        turn_id: turn.into(),
                        kind: AgentItemKind::FinalAnswer,
                        text: Some(text.into()),
                        ..empty_timeline_item()
                    };
                    upsert(runtime, item.clone());
                    runtime.sequence += 1;
                    self.emit(AgentDaemonMessage::ItemUpsert {
                        pane_id,
                        stream_epoch: runtime.epoch,
                        runtime_sequence: runtime.sequence,
                        item,
                    });
                }
                let state = outcome(event).unwrap_or(AgentTurnState::Failed);
                runtime.record_outcome(state, turn.clone(), event["completedAt"].as_i64());
                runtime.completed_turns = runtime.completed_turns.saturating_add(1);
                if let Some(host_turns) = envelope["completedTurns"].as_u64() {
                    runtime.completed_turns = runtime.completed_turns.max(host_turns);
                }
                let remaining = envelope["activeTurns"]
                    .as_array()
                    .and_then(|ids| ids.last())
                    .and_then(Value::as_str);
                let active = remaining.is_some();
                runtime.state = if active {
                    AgentTurnState::Running
                } else {
                    AgentTurnState::Idle
                };
                runtime.turn_id = remaining.map(str::to_owned).or(turn);
                runtime.sequence += 1;
                self.emit(AgentDaemonMessage::TurnState {
                    pane_id,
                    stream_epoch: runtime.epoch,
                    runtime_sequence: runtime.sequence,
                    running_since: runtime.running_since(),
                    turn_id: runtime.turn_id.clone(),
                    state: if active {
                        AgentTurnState::Running
                    } else {
                        state
                    },
                    completed_at: if active {
                        None
                    } else {
                        runtime.last_outcome_completed_at
                    },
                });
                if !active {
                    self.notify_handover();
                }
            }
            Some("permission_requested") => {
                let request = &event["request"];
                project_permission(runtime, request);
                if let Some(item) = runtime
                    .items
                    .get(request["id"].as_str().unwrap_or_default())
                    .cloned()
                {
                    runtime.sequence += 1;
                    self.emit(AgentDaemonMessage::ItemUpsert {
                        pane_id,
                        stream_epoch: runtime.epoch,
                        runtime_sequence: runtime.sequence,
                        item,
                    });
                }
            }
            Some("permission_resolved") => {
                if let Some(id) = event["requestId"].as_str() {
                    runtime.permission_attentions.remove(id);
                }
                if let Some(id) = event["requestId"].as_str()
                    && runtime.pending.remove(id)
                {
                    if let Some(item) = runtime.items.get_mut(id) {
                        item.status = AgentItemStatus::Completed;
                    }
                    runtime.sequence += 1;
                    self.emit(AgentDaemonMessage::AttentionResolved {
                        pane_id,
                        stream_epoch: runtime.epoch,
                        runtime_sequence: runtime.sequence,
                        request_id: id.into(),
                    });
                }
            }
            Some("state") => {
                let state = if envelope["lifecycle"] == "running" {
                    AgentTurnState::Running
                } else {
                    AgentTurnState::Idle
                };
                if runtime.state != state {
                    runtime.state = state;
                    if let Some(turn) = envelope["activeTurns"]
                        .as_array()
                        .and_then(|ids| ids.last())
                        .and_then(Value::as_str)
                    {
                        runtime.turn_id = Some(turn.into());
                    }
                    runtime.sequence += 1;
                    self.emit(AgentDaemonMessage::TurnState {
                        pane_id,
                        stream_epoch: runtime.epoch,
                        runtime_sequence: runtime.sequence,
                        running_since: runtime.running_since(),
                        turn_id: runtime.turn_id.clone(),
                        state,
                        completed_at: None,
                    });
                } else {
                    durable = false;
                }
            }
            _ => {
                durable = false;
            }
        }
        let background_changed = runtime.update_background_tasks(&envelope);
        if background_changed {
            self.background_changed();
        }
        if background_changed || previous_question != runtime.pending_question() {
            let message = runtime.status_snapshot(pane_id);
            self.emit(message);
        }
        // the Host's attention as the Host reports it.
        if runtime.host_attention
            && let Some(attention) = envelope.get("attention").and_then(host_attention)
        {
            if attention.reason == AgentAttentionReason::Permission {
                if let Some(id) = attention.request_id.clone() {
                    runtime.permission_attentions.insert(id, attention.clone());
                }
            } else {
                runtime.attention = Some(attention.clone());
                durable = true;
            }
            let message = attention.message(pane_id, runtime);
            self.emit(message);
        }
        // the Host clears attention once the user has seen the agent.
        if runtime.host_attention
            && envelope["agent"]["requiresAttention"] == false
            && runtime.attention.take().is_some()
        {
            durable = true;
            runtime.sequence += 1;
            self.emit(AgentDaemonMessage::AttentionCleared {
                pane_id,
                stream_epoch: runtime.epoch,
                runtime_sequence: runtime.sequence,
            });
        }
        // A restarted Agent Host resumes the session with the settings it last reported.
        if settings::track_settings(runtime, &envelope["agent"]) {
            durable = true;
        }
        runtime.update_native_title(&envelope["agent"]);
        runtime.update_rewind_pending(&envelope["agent"]);
        if durable {
            self.persist_runtime_preferences_value(pane_id, runtime)
                .await;
        }
        drop(runtimes);
        if let Some(update) = envelope.get("subagent") {
            self.forward_subagent_projection(pane_id, update).await;
        }
    }
    /// Subagent Panes receive their parent's provider subagent updates unchanged. The original
    /// subagent panel keeps its subagent list from them and reads the child's timeline from the
    /// parent on demand.
    async fn forward_subagent_projection(&self, parent: PaneId, update: &Value) {
        let Some(child) = update["subagentId"]
            .as_str()
            .or(update["subagent"]["id"].as_str())
        else {
            return;
        };
        let mut runtimes = self.runtimes.lock().await;
        let parent_agent = runtimes
            .get(&parent)
            .and_then(|runtime| {
                runtime
                    .provider_events
                    .back()
                    .and_then(|event| event.get("agent"))
                    .or_else(|| {
                        runtime
                            .provider_state
                            .as_ref()
                            .and_then(|state| state.get("agent"))
                    })
            })
            .cloned()
            .unwrap_or(Value::Null);
        for (pane_id, runtime) in runtimes
            .iter_mut()
            .filter(|(_, runtime)| runtime.projection_parent == Some(parent))
        {
            let own = runtime.thread_id == child;
            // Another child's rows belong to its own Pane; its list entry still feeds this
            // Pane's nested subagent track.
            if update["type"] == "timeline" && !own {
                continue;
            }
            if own {
                if let Some(epoch) = update["epoch"].as_str() {
                    runtime.provider_epoch = epoch.into();
                }
                // The Pane's status follows the original subagent status.
                let state = if update["subagent"]["status"] == "running" {
                    AgentTurnState::Running
                } else {
                    AgentTurnState::Idle
                };
                if update["type"] == "upsert" && runtime.state != state {
                    runtime.state = state;
                    runtime.sequence += 1;
                    self.emit(AgentDaemonMessage::TurnState {
                        pane_id: *pane_id,
                        stream_epoch: runtime.epoch,
                        runtime_sequence: runtime.sequence,
                        running_since: None,
                        turn_id: runtime.turn_id.clone(),
                        state,
                        completed_at: None,
                    });
                }
            }
            let lifecycle = if runtime.state == AgentTurnState::Running {
                "running"
            } else {
                "idle"
            };
            runtime.provider_sequence += 1;
            let agent = projection_agent(&parent_agent, *pane_id, lifecycle == "running");
            let envelope = json!({"agent":agent,"sessionId":runtime.thread_id,"sequence":runtime.provider_sequence,"epoch":runtime.provider_epoch,"event":{"type":"state","lifecycle":lifecycle},"subagent":update,"lifecycle":lifecycle,"activeTurns":[]});
            runtime.provider_events.push_back(envelope.clone());
            while runtime.provider_events.len() > 2048 {
                runtime.provider_events.pop_front();
            }
            runtime.sequence += 1;
            self.emit(AgentDaemonMessage::Provider {
                pane_id: *pane_id,
                stream_epoch: runtime.epoch,
                runtime_sequence: runtime.sequence,
                envelope,
            });
        }
    }
}

/// An attention the Host reported with the Host's own notification text.
fn host_attention(value: &Value) -> Option<ProviderAttention> {
    Some(ProviderAttention {
        reason: serde_json::from_value(value["reason"].clone()).ok()?,
        turn_id: value["turnId"].as_str().map(str::to_owned),
        request_id: value["permissionRequestId"]
            .as_str()
            .or(value["responseId"].as_str())
            .map(str::to_owned),
        timestamp: value["timestamp"].as_str()?.to_owned(),
        preview: (value["preview"] == true)
            .then(|| value["notification"]["body"].as_str().map(str::to_owned))
            .flatten(),
    })
}

/// A child Pane is a read-only view of its parent's provider, never a native owner.
pub(super) fn projection_agent(source: &Value, pane: PaneId, running: bool) -> Value {
    let mut agent = source.clone();
    agent["id"] = json!(pane);
    agent["status"] = json!(if running { "running" } else { "idle" });
    agent["activeTurn"] = Value::Null;
    if let Some(capabilities) = agent["capabilities"].as_object_mut() {
        for value in capabilities.values_mut() {
            *value = json!(false);
        }
    }
    agent["features"] = json!([]);
    agent["pendingPermissions"] = json!([]);
    agent["persistence"] = Value::Null;
    agent["requiresAttention"] = json!(false);
    agent["attentionReason"] = Value::Null;
    agent["attentionTimestamp"] = Value::Null;
    agent["lastError"] = Value::Null;
    agent
}

/// Project only the Host's interpreted runtime summary; native payloads stay opaque.
fn outcome(event: &Value) -> Option<AgentTurnState> {
    match event["type"].as_str()? {
        "turn_completed" => Some(AgentTurnState::Completed),
        "turn_failed" => Some(AgentTurnState::Failed),
        "turn_canceled" => Some(AgentTurnState::Interrupted),
        _ => None,
    }
}

fn project_permission(runtime: &mut AgentRuntime, request: &Value) {
    let Some(id) = request["id"].as_str() else {
        return;
    };
    runtime.pending.insert(id.into());
    upsert(
        runtime,
        AgentTimelineItem {
            id: id.into(),
            turn_id: runtime.turn_id.clone().unwrap_or_default(),
            kind: if request["kind"] == "question" {
                AgentItemKind::Question
            } else {
                AgentItemKind::Approval
            },
            status: AgentItemStatus::Pending,
            requested_at: request["requestedAt"].as_i64(),
            delivery: (request["name"] == crate::agent_runtime::codex_questions::NAME)
                .then_some(stoa_protocol::AgentMessageDelivery::Async),
            title: request["title"]
                .as_str()
                .or(request["name"].as_str())
                .map(str::to_owned),
            text: request["description"].as_str().map(str::to_owned),
            ..empty_timeline_item()
        },
    );
}

fn project_subagent(runtime: &mut AgentRuntime, descriptor: &Value) {
    let Some(id) = descriptor["id"].as_str() else {
        return;
    };
    let status = match descriptor["status"].as_str() {
        Some("running") => AgentSubagentStatus::Running,
        Some("failed") => AgentSubagentStatus::Failed,
        Some("canceled") => AgentSubagentStatus::Interrupted,
        _ => AgentSubagentStatus::Completed,
    };
    runtime.subagents.insert(
        id.into(),
        AgentSubagent {
            thread_id: id.into(),
            status,
            name: descriptor["title"].as_str().unwrap_or("Subagent").into(),
            summary: descriptor["description"].as_str().map(str::to_owned),
        },
    );
}

/// A small summary index for Stoa's identities, delivery receipts and composer
/// references. Rendering always consumes the unmodified upstream timeline. A message another
/// agent sent in (a subagent's report, another session's message) is not the user's request.
fn project_message(row: &Value) -> Option<AgentTimelineItem> {
    let message = &row["item"];
    if message["type"] != "user_message" || message["sender"]["kind"] == "agent" {
        return None;
    }
    let id = message["clientMessageId"]
        .as_str()
        .or(message["messageId"].as_str())?;
    Some(AgentTimelineItem {
        id: id.into(),
        turn_id: row["turnId"].as_str().unwrap_or(id).into(),
        kind: AgentItemKind::UserMessage,
        text: message["text"].as_str().map(str::to_owned),
        status: AgentItemStatus::Completed,
        ..empty_timeline_item()
    })
}

#[cfg(test)]
mod tests {
    use super::super::tests::test_manager;
    use super::*;

    fn event(sequence: u64, value: Value) -> Value {
        json!({"sessionId":"native-session","epoch":"provider-epoch","sequence":sequence,"activeTurns":[],"lifecycle":"idle","event":value})
    }
    fn state(sequence: u64) -> Value {
        json!({"sequence":sequence,"lifecycle":"idle","timeline":{"epoch":"provider-epoch","rows":[]},"pendingPermissions":[],"subagents":[],"activeTurns":[]})
    }
    async fn fixture() -> (Arc<AgentManager>, PaneId) {
        let manager = test_manager().await;
        let pane = PaneId::new();
        manager
            .insert_runtime(pane, "claude".into(), "native-session".into())
            .await;
        (manager, pane)
    }
    fn drain(events: &mut broadcast::Receiver<AgentDaemonMessage>) -> Vec<AgentDaemonMessage> {
        let mut result = Vec::new();
        while let Ok(value) = events.try_recv() {
            result.push(value);
        }
        result
    }

    #[tokio::test]
    async fn deferred_claude_identity_is_persisted_when_the_original_provider_allocates_it() {
        let manager = test_manager().await;
        let pane = PaneId::new();
        let pending = format!("stoa-pending:{pane}");
        manager
            .insert_runtime(pane, "claude".into(), pending.clone())
            .await;
        manager.persist_runtime_preferences(pane).await.unwrap();
        let before = db::load_agent_runtime_preferences(&manager.pool, pane)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(before.native_session_id, None);
        let mut initial = state(0);
        initial["sessionId"] = Value::Null;
        manager
            .install_provider_snapshot(pane, initial)
            .await
            .unwrap();
        assert_eq!(manager.runtimes.lock().await[&pane].thread_id, pending);

        // The native identity arrives in the first provider event, without forcing initialization.
        manager
            .consume_provider_event(pane, event(1, json!({"type":"state"})))
            .await;
        assert!(!manager.thread_panes.lock().await.contains_key(&pending));
        assert_eq!(manager.thread_panes.lock().await["native-session"], pane);
        let recovered = db::load_agent_runtime_preferences(&manager.pool, pane)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            recovered.native_session_id.as_deref(),
            Some("native-session")
        );

        // A later snapshot without an ID cannot erase the one needed after Host restart.
        let mut later = state(2);
        later["sessionId"] = Value::Null;
        manager
            .install_provider_snapshot(pane, later)
            .await
            .unwrap();
        assert_eq!(
            manager.runtimes.lock().await[&pane].thread_id,
            "native-session"
        );
        manager.runtimes.lock().await.clear();
        manager.thread_panes.lock().await.clear();
        let stored = db::load_agent_runtime_preferences(&manager.pool, pane)
            .await
            .unwrap()
            .unwrap();
        manager
            .insert_runtime(pane, "claude".into(), stored.native_session_id.unwrap())
            .await;
        assert_eq!(manager.thread_panes.lock().await["native-session"], pane);
    }

    #[tokio::test]
    async fn deferred_identity_replaces_the_pending_one_on_the_server() {
        use axum::{Json, Router, extract::Path, routing::post};
        let daemon_id = DaemonId::new();
        let pane = PaneId::new();
        let (sent, mut received) = tokio::sync::mpsc::unbounded_channel();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new().route(
            "/api/daemons/{daemon}/agent-panes/{pane}/session",
            post(
                move |Path((daemon, pane)): Path<(DaemonId, PaneId)>,
                      Json(request): Json<stoa_protocol::StoredAgentBind>| {
                    let sent = sent.clone();
                    async move {
                        sent.send((daemon, pane, request)).unwrap();
                        Json(())
                    }
                },
            ),
        );
        let api_server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let directory = std::env::temp_dir().join(format!("stoa-agent-test-{}", Uuid::now_v7()));
        let manager = AgentManager::new(
            ServerApi::new(url.parse().unwrap()).unwrap(),
            daemon_id,
            String::new(),
            db::test_pool().await,
            directory.join("uploads"),
            directory,
        );
        manager.set_fixture_host_key();
        manager
            .insert_runtime(
                pane,
                "claude".into(),
                format!("{}{pane}", stoa_domain::PENDING_PROVIDER_SESSION_PREFIX),
            )
            .await;
        manager
            .consume_provider_event(pane, event(1, json!({"type":"state"})))
            .await;
        let (bound_daemon, bound_pane, request) =
            tokio::time::timeout(std::time::Duration::from_secs(5), received.recv())
                .await
                .unwrap()
                .unwrap();
        assert_eq!((bound_daemon, bound_pane), (daemon_id, pane));
        let opened: Value = crate::e2e::open_value(
            &AgentManager::FIXTURE_HOST_KEY,
            daemon_id,
            1,
            "pane.content",
            request.content.sealed.as_ref().unwrap(),
        )
        .unwrap();
        assert_eq!(opened["provider"], "claude");
        assert_eq!(opened["providerSessionId"], "native-session");

        // A native identity is never replaced on the Server.
        let mut renamed = event(2, json!({"type":"state"}));
        renamed["sessionId"] = json!("other-session");
        manager.consume_provider_event(pane, renamed).await;
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        assert!(received.try_recv().is_err());
        api_server.abort();
    }

    #[tokio::test]
    async fn autonomous_wake_and_completion_relay_the_answer_before_status_once() {
        let (manager, pane) = fixture().await;
        let mut ready = state(0);
        ready["workspaceFeatures"] = json!({"agentAttention": true});
        manager
            .install_provider_snapshot(pane, ready)
            .await
            .unwrap();
        let mut events = manager.subscribe();
        for (sequence, turn) in [(1, "foreground"), (4, "automatic-wake")] {
            let mut start = event(sequence, json!({"type":"turn_started","turnId":turn}));
            start["lifecycle"] = json!("running");
            start["activeTurns"] = json!([turn]);
            start["agent"] =
                json!({"activeTurn":{"turnId": turn,"startedAt":"2026-01-01T00:00:00.123Z"}});
            manager.consume_provider_event(pane, start).await;
            assert_eq!(
                manager.runtimes.lock().await[&pane].navigation_state(),
                AgentTurnState::Running
            );
            let mut done = event(sequence + 1, json!({"type":"turn_completed","turnId":turn}));
            done["completionText"] = json!(format!("answer for {turn}"));
            manager.consume_provider_event(pane, done.clone()).await;
            let messages = drain(&mut events);
            assert!(messages.iter().any(|message| matches!(
                message,
                AgentDaemonMessage::TurnState {
                    running_since: Some(1_767_225_600_123),
                    state: AgentTurnState::Running,
                    ..
                }
            )));
            let answer=messages.iter().position(|message|matches!(message,AgentDaemonMessage::ItemUpsert {item,..} if item.kind==AgentItemKind::FinalAnswer && item.text==Some(format!("answer for {turn}")))).unwrap();
            let completion = messages
                .iter()
                .position(|message| {
                    matches!(
                        message,
                        AgentDaemonMessage::TurnState {
                            state: AgentTurnState::Completed,
                            ..
                        }
                    )
                })
                .unwrap();
            assert!(answer < completion);
            manager.consume_provider_event(pane, done).await;
            assert!(drain(&mut events).is_empty());
            // the Host's attention for the finished turn follows in an envelope of its own.
            let mut finished = event(sequence + 2, json!({"type":"state","lifecycle":"idle"}));
            finished["agent"] = json!({"requiresAttention": true});
            finished["attention"] = json!({"reason":"finished","turnId":turn,"timestamp":"2026-10-18T00:00:00.000Z","preview":true,"permissionRequestId":null,"notification":{"title":"Agent finished","body":format!("answer for {turn}")}});
            manager.consume_provider_event(pane, finished).await;
            assert!(drain(&mut events).iter().any(|message| matches!(message, AgentDaemonMessage::Attention {turn_id:Some(id),..} if id==turn)));
            assert_eq!(
                manager.runtimes.lock().await[&pane]
                    .navigation_turn_id()
                    .as_deref(),
                Some(turn)
            );
        }
        let replay = manager.replay_statuses().await;
        assert!(
            matches!(&replay[0],AgentDaemonMessage::ItemUpsert {item,..} if item.text.as_deref()==Some("answer for automatic-wake"))
        );
        assert!(matches!(
            replay.iter().rev().nth(1),
            Some(AgentDaemonMessage::StatusSnapshot {
                state: AgentTurnState::Completed,
                ..
            })
        ));
        // The latest uncleared attention follows its status.
        assert!(
            matches!(replay.last(),Some(AgentDaemonMessage::Attention {reason:AgentAttentionReason::Finished,turn_id:Some(turn),..}) if turn=="automatic-wake")
        );
    }

    #[tokio::test]
    async fn overlapping_completion_and_native_cancel_preserve_foreground_liveness() {
        let (manager, pane) = fixture().await;
        manager
            .consume_provider_event(
                pane,
                event(1, json!({"type":"turn_started","turnId":"foreground"})),
            )
            .await;
        let mut completed = event(2, json!({"type":"turn_completed","turnId":"helper-wake"}));
        completed["activeTurns"] = json!(["foreground"]);
        completed["lifecycle"] = json!("running");
        completed["agent"] =
            json!({"activeTurn":{"turnId":"foreground","startedAt":"2026-01-01T00:00:00.123Z"}});
        let mut events = manager.subscribe();
        manager.consume_provider_event(pane, completed).await;
        assert!(drain(&mut events).iter().any(|message| matches!(message,
            AgentDaemonMessage::TurnState { turn_id: Some(id), running_since: Some(1_767_225_600_123), .. }
            if id == "foreground"
        )));
        assert_eq!(
            manager.runtimes.lock().await[&pane].navigation_state(),
            AgentTurnState::Running
        );
        assert_eq!(
            manager.runtimes.lock().await[&pane]
                .navigation_turn_id()
                .as_deref(),
            Some("foreground")
        );
        manager
            .consume_provider_event(
                pane,
                event(
                    3,
                    json!({"type":"turn_canceled","turnId":"foreground","reason":"interrupted"}),
                ),
            )
            .await;
        assert_eq!(
            manager.runtimes.lock().await[&pane].navigation_state(),
            AgentTurnState::Interrupted
        );
    }

    #[tokio::test]
    async fn pending_questions_survive_disconnect_and_only_the_matching_resolution_settles() {
        let (manager, pane) = fixture().await;
        manager
            .consume_provider_event(
                pane,
                event(1, json!({"type":"turn_started","turnId":"live"})),
            )
            .await;
        let mut events = manager.subscribe();
        for (seq, id, name) in [
            (2, "sync", "request_user_input"),
            (3, "async", "request_user_input_async"),
        ] {
            manager.consume_provider_event(pane,event(seq,json!({"type":"permission_requested","request":{"id":id,"kind":"question","name":name,"title":"Choose","requestedAt":seq * 100,"input":{"questions":[{"id":"first","question":"A?"},{"id":"second","question":"B?"}]}}}))).await;
        }
        let runtimes = manager.runtimes.lock().await;
        let runtime = &runtimes[&pane];
        assert_eq!(runtime.items["sync"].delivery, None);
        assert_eq!(
            runtime.items["async"].delivery,
            Some(stoa_protocol::AgentMessageDelivery::Async)
        );
        assert_eq!(
            snapshot(runtime)
                .items
                .iter()
                .filter(|item| item.status == AgentItemStatus::Pending)
                .count(),
            2
        );
        drop(runtimes);
        for (seq, id) in [(4, "unknown"), (5, "sync"), (6, "sync")] {
            manager
                .consume_provider_event(
                    pane,
                    event(seq, json!({"type":"permission_resolved","requestId":id})),
                )
                .await;
        }
        let messages = drain(&mut events);
        assert_eq!(messages.iter().filter(|message|matches!(message,AgentDaemonMessage::AttentionResolved {request_id,..} if request_id=="sync")).count(),1);
        let pending_statuses = |messages: &[AgentDaemonMessage]| {
            messages
                .iter()
                .filter_map(|message| match message {
                    AgentDaemonMessage::StatusSnapshot {
                        pending_question, ..
                    } => Some(*pending_question),
                    _ => None,
                })
                .collect::<Vec<_>>()
        };
        assert_eq!(
            pending_statuses(&messages),
            [
                Some(AgentPendingQuestion { since: Some(200) }),
                Some(AgentPendingQuestion { since: Some(300) }),
            ]
        );
        let status = messages
            .iter()
            .find(|message| matches!(message, AgentDaemonMessage::StatusSnapshot { .. }))
            .unwrap();
        manager.set_fixture_host_key();
        for (supports_summary, expected) in [(true, Some(json!({"since": 200}))), (false, None)] {
            let frames = crate::agent_sealed::AgentSealedRoute::shared(|header| {
                supports_summary && header == "stoa-agent-pending-question"
            })
            .events(status.clone(), &manager, true, None)
            .unwrap();
            let [frame] = frames.as_slice() else {
                panic!("expected one Host-global frame");
            };
            let frame: Value = serde_json::from_str(frame).unwrap();
            assert_eq!(frame.get("pendingQuestion"), expected.as_ref());
            assert!(frame["sealed"].is_string());
        }
        let runtimes = manager.runtimes.lock().await;
        assert_eq!(runtimes[&pane].pending.len(), 1);
        assert!(runtimes[&pane].pending.contains("async"));
        drop(runtimes);
        manager
            .install_provider_snapshot(pane, state(7))
            .await
            .unwrap();
        assert_eq!(pending_statuses(&drain(&mut events)), [None]);
        let runtimes = manager.runtimes.lock().await;
        assert!(
            snapshot(&runtimes[&pane])
                .items
                .iter()
                .all(|item| item.status != AgentItemStatus::Pending)
        );
        assert_eq!(
            runtimes[&pane].items["async"].status,
            AgentItemStatus::Completed
        );
    }

    #[tokio::test]
    async fn background_work_reaches_the_server_once_per_change_and_in_replays() {
        let (manager, pane) = fixture().await;
        let mut events = manager.subscribe();
        let shell = json!([{"id":"b1","kind":"local_bash","description":"Run the tests"}]);
        let reported = |messages: Vec<AgentDaemonMessage>| {
            messages
                .into_iter()
                .filter_map(|message| match message {
                    AgentDaemonMessage::StatusSnapshot {
                        background_tasks, ..
                    } => Some(background_tasks.len()),
                    _ => None,
                })
                .collect::<Vec<_>>()
        };
        // The control connection's report wakes on exactly these changes.
        let mut relayed = manager.background_changes();
        let mut first = event(1, json!({"type":"state","lifecycle":"idle"}));
        first["backgroundTasks"] = shell.clone();
        manager.consume_provider_event(pane, first).await;
        assert_eq!(reported(drain(&mut events)), vec![1]);
        assert!(relayed.has_changed().unwrap());
        relayed.mark_unchanged();
        // The same set again changes nothing; the Host repeats it on every report.
        let mut same = event(2, json!({"type":"state","lifecycle":"idle"}));
        same["backgroundTasks"] = shell;
        manager.consume_provider_event(pane, same).await;
        assert!(reported(drain(&mut events)).is_empty());
        assert!(!relayed.has_changed().unwrap());
        assert_eq!(reported(manager.replay_statuses().await), vec![1]);
        let mut done = event(3, json!({"type":"state","lifecycle":"idle"}));
        done["backgroundTasks"] = json!([]);
        manager.consume_provider_event(pane, done).await;
        assert_eq!(reported(drain(&mut events)), vec![0]);
        assert!(relayed.has_changed().unwrap());
    }

    #[tokio::test]
    async fn a_snapshot_racing_live_events_keeps_newer_state_and_replay() {
        let (manager, pane) = fixture().await;
        manager
            .consume_provider_event(
                pane,
                event(8, json!({"type":"turn_started","turnId":"new-turn"})),
            )
            .await;
        manager
            .install_provider_snapshot(pane, state(7))
            .await
            .unwrap();
        let runtimes = manager.runtimes.lock().await;
        let runtime = &runtimes[&pane];
        assert_eq!(runtime.state, AgentTurnState::Running);
        let snapshot = snapshot(runtime);
        let opaque = snapshot.provider_state.unwrap();
        assert_eq!(opaque["sequence"], 7);
        assert_eq!(opaque["events"][0]["sequence"], 8);
        drop(runtimes);
        let mut newer = state(9);
        newer["lifecycle"] = json!("running"); // background work may have no foreground turn
        manager
            .install_provider_snapshot(pane, newer)
            .await
            .unwrap();
        assert_eq!(
            manager.runtimes.lock().await[&pane].state,
            AgentTurnState::Running
        );
    }

    async fn stored_settings(manager: &AgentManager, pane: PaneId) -> Option<Value> {
        db::load_agent_runtime_preferences(&manager.pool, pane)
            .await
            .unwrap()
            .and_then(|preferences| preferences.settings)
    }

    #[tokio::test]
    async fn the_chosen_settings_follow_what_the_host_reports_for_the_next_resume() {
        let (manager, pane) = fixture().await;
        manager
            .install_provider_snapshot(pane, state(1))
            .await
            .unwrap();
        assert_eq!(stored_settings(&manager, pane).await, None);
        let reported = || {
            json!({"currentModeId":"bypassPermissions","model":"claude-opus-5-5",
                "thinkingOptionId":"ultracode",
                "options":{"fast_mode":false}})
        };
        // Settings nobody chose are the agent's own and are not kept.
        let mut changed = event(2, json!({"type":"state","lifecycle":"idle"}));
        changed["agent"] = reported();
        manager.consume_provider_event(pane, changed).await;
        assert_eq!(stored_settings(&manager, pane).await, None);
        // A mode and Fast the user chose follow what the session reports.
        settings::keep_chosen(
            manager.runtimes.lock().await.get_mut(&pane).unwrap(),
            &json!({"modeId":"plan","featureValues":{"fast_mode":true}}),
        );
        let mut changed = event(3, json!({"type":"state","lifecycle":"idle"}));
        changed["agent"] = reported();
        manager.consume_provider_event(pane, changed).await;
        assert_eq!(
            stored_settings(&manager, pane).await,
            Some(json!({"modeId":"bypassPermissions","featureValues":{"fast_mode":false}}))
        );
        // An envelope without the agent's settings keeps them.
        manager
            .consume_provider_event(pane, event(4, json!({"type":"state","lifecycle":"idle"})))
            .await;
        assert_eq!(
            stored_settings(&manager, pane).await.unwrap()["modeId"],
            "bypassPermissions"
        );
        // A newer snapshot reports a change made while this Daemon was away.
        let mut later = state(5);
        later["agent"] = json!({"currentModeId":"plan"});
        manager
            .install_provider_snapshot(pane, later)
            .await
            .unwrap();
        assert_eq!(
            stored_settings(&manager, pane).await,
            Some(json!({"modeId":"plan","featureValues":{"fast_mode":false}}))
        );
    }

    #[tokio::test]
    async fn provider_attention_is_delivered_kept_until_cleared_and_replayed() {
        let (manager, pane) = fixture().await;
        let mut ready = state(1);
        ready["workspaceFeatures"] = json!({"agentAttention": true});
        manager
            .install_provider_snapshot(pane, ready)
            .await
            .unwrap();
        let mut events = manager.subscribe();
        let mut finished = event(2, json!({"type":"state","lifecycle":"idle"}));
        finished["agent"] = json!({"requiresAttention": true});
        finished["attention"] = json!({"reason":"finished","turnId":"one:turn","timestamp":"2026-10-18T00:00:00.000Z","preview":true,"permissionRequestId":null,"notification":{"title":"Agent finished","body":"All done"}});
        manager.consume_provider_event(pane, finished).await;
        let attention = drain(&mut events)
            .into_iter()
            .find(|message| matches!(message, AgentDaemonMessage::Attention { .. }))
            .unwrap();
        assert!(
            matches!(&attention, AgentDaemonMessage::Attention {reason:AgentAttentionReason::Finished,turn_id:Some(turn),preview:Some(preview),..} if turn=="one:turn" && preview=="All done")
        );
        let stored = db::load_agent_runtime_preferences(&manager.pool, pane)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.attention.unwrap()["turnId"], "one:turn");
        // A permission without a preview carries no text: the Server writes its own.
        let mut permission = event(
            3,
            json!({"type":"permission_requested","request":{"id":"ask"}}),
        );
        permission["agent"] = json!({"requiresAttention": true});
        permission["attention"] = json!({"reason":"permission","turnId":"one:next","timestamp":"t2","preview":false,"permissionRequestId":"ask","notification":{"title":"x","body":"Permission requested."}});
        manager.consume_provider_event(pane, permission).await;
        assert!(drain(&mut events).iter().any(|message| matches!(message, AgentDaemonMessage::Attention {reason:AgentAttentionReason::Permission,request_id:Some(id),preview:None,..} if id=="ask")));
        let replay = manager.replay_statuses().await;
        assert_eq!(
            replay
                .iter()
                .filter(|message| matches!(message, AgentDaemonMessage::Attention { .. }))
                .count(),
            2
        );
        let mut resolved = event(4, json!({"type":"permission_resolved","requestId":"ask"}));
        resolved["agent"] = json!({"requiresAttention": true});
        manager.consume_provider_event(pane, resolved).await;
        let mut seen = event(5, json!({"type":"state","lifecycle":"idle"}));
        seen["agent"] = json!({"requiresAttention": false});
        manager.consume_provider_event(pane, seen).await;
        assert!(drain(&mut events).iter().any(|message| matches!(message, AgentDaemonMessage::AttentionCleared { pane_id, .. } if *pane_id == pane)));
        assert!(
            !manager
                .replay_statuses()
                .await
                .iter()
                .any(|message| matches!(message, AgentDaemonMessage::Attention { .. }))
        );
        assert!(
            db::load_agent_runtime_preferences(&manager.pool, pane)
                .await
                .unwrap()
                .unwrap()
                .attention
                .is_none()
        );
    }

    #[tokio::test]
    async fn a_question_and_a_stopped_turn_relay_the_attention_the_host_reports() {
        let (manager, pane) = fixture().await;
        let mut ready = state(1);
        ready["workspaceFeatures"] = json!({"agentAttention": true});
        manager
            .install_provider_snapshot(pane, ready)
            .await
            .unwrap();
        let mut events = manager.subscribe();
        let mut started = event(2, json!({"type":"turn_started","turnId":"t"}));
        started["activeTurns"] = json!(["t"]);
        manager.consume_provider_event(pane, started).await;
        let mut asked = event(
            3,
            json!({"type":"permission_requested","request":{"id":"q","kind":"question","name":"AskUserQuestion","input":{"questions":[{"question":"Which one?"}]}}}),
        );
        asked["activeTurns"] = json!(["t"]);
        manager.consume_provider_event(pane, asked).await;
        let mut asking = event(4, json!({"type":"state","lifecycle":"running"}));
        asking["lifecycle"] = json!("running");
        asking["activeTurns"] = json!(["t"]);
        asking["agent"] = json!({"requiresAttention": true});
        asking["attention"] = json!({"reason":"permission","turnId":"t","timestamp":"2026-10-18T00:00:00.000Z","preview":true,"permissionRequestId":"q","notification":{"title":"Agent needs input","body":"Which one?"}});
        manager.consume_provider_event(pane, asking).await;
        let mut stopped = event(
            5,
            json!({"type":"turn_canceled","turnId":"t","reason":"interrupted"}),
        );
        stopped["completionText"] = json!("Partial answer");
        manager.consume_provider_event(pane, stopped).await;
        let mut finished = event(6, json!({"type":"state","lifecycle":"idle"}));
        finished["agent"] = json!({"requiresAttention": true});
        finished["attention"] = json!({"reason":"finished","turnId":"t","timestamp":"2026-10-18T00:00:01.000Z","preview":true,"permissionRequestId":null,"notification":{"title":"Agent finished","body":"Partial answer"}});
        manager.consume_provider_event(pane, finished).await;
        let attentions: Vec<_> = drain(&mut events)
            .into_iter()
            .filter_map(|message| match message {
                AgentDaemonMessage::Attention {
                    reason,
                    turn_id,
                    preview,
                    ..
                } => Some((reason, turn_id, preview)),
                _ => None,
            })
            .collect();
        assert_eq!(
            attentions,
            vec![
                (
                    AgentAttentionReason::Permission,
                    Some("t".into()),
                    Some("Which one?".into())
                ),
                // the Host reports a turn the user stopped as finished too.
                (
                    AgentAttentionReason::Finished,
                    Some("t".into()),
                    Some("Partial answer".into())
                ),
            ]
        );
    }

    #[tokio::test]
    async fn pane_names_reach_the_provider_only_when_they_differ() {
        use stoa_domain::{DaemonId, Name, Tab, TabId, Workspace, WorkspaceId};
        let (manager, pane) = fixture().await;
        let workspace_id = WorkspaceId::new();
        let tab = Tab::new_root_agent(
            TabId::new(),
            workspace_id,
            pane,
            Name::new("Terminal").unwrap(),
            "claude",
            "native-session".to_owned(),
        );
        let identity = |title: Option<&str>, manual: Option<&str>| stoa_protocol::IdentityView {
            id: pane.as_uuid(),
            title: title.map(str::to_owned),
            description: title.map(|_| "Generated from the conversation".to_owned()),
            manual_title: manual.map(str::to_owned),
            native_title: None,
            native_title_named: false,
            revision: 0,
        };
        let work = |identity: stoa_protocol::IdentityView| {
            vec![stoa_protocol::MetadataWork {
                workspace: Workspace::new(
                    workspace_id,
                    DaemonId::new(),
                    Name::new("Workspace").unwrap(),
                    tab.id,
                ),
                tabs: vec![tab.clone()],
                identities: vec![identity],
            }]
        };
        let shared = |manager: &Arc<AgentManager>| {
            let manager = Arc::clone(manager);
            async move {
                manager.runtimes.lock().await[&pane]
                    .title_share
                    .as_ref()
                    .and_then(|(name, _)| name.clone())
            }
        };
        // the Host keeps its provisional title until Stoa names the Pane; a default label from
        // the Pane's Terminal past is not a name.
        manager.share_pane_titles(&work(identity(None, None))).await;
        assert_eq!(shared(&manager).await, None);
        let mut placeholder = identity(Some("Terminal"), None);
        placeholder.description = None;
        manager.share_pane_titles(&work(placeholder)).await;
        assert_eq!(shared(&manager).await, None);
        manager
            .runtimes
            .lock()
            .await
            .get_mut(&pane)
            .unwrap()
            .provider_events
            .push_back(json!({"agent":{"title":"Login fix"}}));
        manager
            .share_pane_titles(&work(identity(Some("Login fix"), None)))
            .await;
        assert_eq!(shared(&manager).await, None);
        // A manual rename wins over the generated name.
        manager
            .share_pane_titles(&work(identity(Some("Login fix"), Some("Auth"))))
            .await;
        assert_eq!(shared(&manager).await.as_deref(), Some("Auth"));
        let first = manager.runtimes.lock().await[&pane].title_share.clone();
        manager
            .share_pane_titles(&work(identity(Some("Login fix"), Some("Auth"))))
            .await;
        assert_eq!(manager.runtimes.lock().await[&pane].title_share, first);
    }

    #[tokio::test]
    async fn stage_one_native_titles_stay_in_the_local_projection() {
        let (manager, pane) = fixture().await;
        let mut events = manager.subscribe();
        let titles = |events: &mut broadcast::Receiver<AgentDaemonMessage>| {
            drain(events)
                .into_iter()
                .filter_map(|message| match message {
                    AgentDaemonMessage::NativeTitle { title, named, .. } => Some((title, named)),
                    _ => None,
                })
                .collect::<Vec<_>>()
        };
        let with_agent = |sequence, agent: Value| {
            let mut update = event(sequence, json!({"type":"state"}));
            update["agent"] = agent;
            update
        };
        // A title only in the agent's state payload is not reported.
        manager
            .consume_provider_event(pane, with_agent(1, json!({"title":"Fix"})))
            .await;
        assert!(titles(&mut events).is_empty());
        manager
            .consume_provider_event(pane, with_agent(2, json!({"nativeTitle":null})))
            .await;
        manager
            .consume_provider_event(pane, with_agent(3, json!({"nativeTitle":" Login fix "})))
            .await;
        manager
            .consume_provider_event(pane, with_agent(4, json!({"nativeTitle":"Login fix"})))
            .await;
        assert!(titles(&mut events).is_empty());
        // A change to the named flag is also kept local.
        manager
            .consume_provider_event(
                pane,
                with_agent(
                    5,
                    json!({"nativeTitle":"Login fix","nativeTitleNamed":false}),
                ),
            )
            .await;
        assert!(titles(&mut events).is_empty());
        // Reconciliation with the Server does not emit a native title.
        use stoa_domain::{DaemonId, Name, Tab, TabId, Workspace, WorkspaceId};
        let workspace_id = WorkspaceId::new();
        let tab = Tab::new_root_agent(
            TabId::new(),
            workspace_id,
            pane,
            Name::new("Terminal").unwrap(),
            "claude",
            "native-session".to_owned(),
        );
        let work = |native_title: Option<&str>, named: bool| {
            vec![stoa_protocol::MetadataWork {
                workspace: Workspace::new(
                    workspace_id,
                    DaemonId::new(),
                    Name::new("Workspace").unwrap(),
                    tab.id,
                ),
                tabs: vec![tab.clone()],
                identities: vec![stoa_protocol::IdentityView {
                    id: pane.as_uuid(),
                    title: Some("Generated".into()),
                    description: Some("Generated from the conversation".into()),
                    manual_title: None,
                    native_title: native_title.map(str::to_owned),
                    native_title_named: named,
                    revision: 0,
                }],
            }]
        };
        let shared = |manager: &Arc<AgentManager>| {
            let manager = Arc::clone(manager);
            async move {
                manager.runtimes.lock().await[&pane]
                    .title_share
                    .as_ref()
                    .and_then(|(name, _)| name.clone())
            }
        };
        manager.share_pane_titles(&work(None, false)).await;
        assert!(titles(&mut events).is_empty());
        // A stored named flag does not trigger a report either.
        manager
            .share_pane_titles(&work(Some("Login fix"), true))
            .await;
        assert!(titles(&mut events).is_empty());
        manager
            .share_pane_titles(&work(Some("Login fix"), false))
            .await;
        assert!(titles(&mut events).is_empty());
        // A title the agent made up is not the Pane's name for the Host over a generated one.
        assert_eq!(shared(&manager).await.as_deref(), Some("Generated"));
        // A title a person set is.
        manager
            .consume_provider_event(
                pane,
                with_agent(
                    6,
                    json!({"nativeTitle":"Login fix","nativeTitleNamed":true}),
                ),
            )
            .await;
        manager
            .share_pane_titles(&work(Some("Login fix"), true))
            .await;
        assert_eq!(shared(&manager).await.as_deref(), Some("Login fix"));
        // A Pane left with no name, as when titles are turned off, takes the shared one back.
        manager
            .consume_provider_event(
                pane,
                with_agent(7, json!({"title":"Login fix","nativeTitle":null})),
            )
            .await;
        let mut unnamed = work(None, false);
        unnamed[0].identities[0].title = None;
        unnamed[0].identities[0].description = None;
        manager.share_pane_titles(&unnamed).await;
        let runtimes = manager.runtimes.lock().await;
        assert!(matches!(runtimes[&pane].title_share, Some((None, _))));
    }

    #[tokio::test]
    async fn child_projection_never_replaces_a_standalone_session_owner() {
        let (manager, parent) = fixture().await;
        let owner = PaneId::new();
        let projection = PaneId::new();
        manager
            .insert_runtime(owner, "claude".into(), "child".into())
            .await;
        manager
            .insert_projection(projection, parent, "claude", "child")
            .await;
        assert_eq!(manager.thread_panes.lock().await["child"], owner);
        let mut events = manager.subscribe();
        let mut update = event(1, json!({"type":"state"}));
        update["subagent"] =
            json!({"type":"upsert","subagent":{"id":"child","title":null,"status":"running"}});
        manager.consume_provider_event(parent, update).await;
        assert_eq!(
            manager.runtimes.lock().await[&parent].subagents["child"].name,
            "Subagent"
        );
        let child_row = json!({"seq":1,"item":{"type":"assistant_message","messageId":"child-output","text":"finished"}});
        manager.forward_subagent_projection(parent,&json!({"type":"timeline","subagentId":"child","epoch":"child-epoch","row":child_row})).await;
        // The original subagent update reaches the child Pane unchanged, without a fake stream.
        assert!(drain(&mut events).iter().any(|message|matches!(message,AgentDaemonMessage::Provider {pane_id,envelope,..} if *pane_id==projection && envelope["subagent"]["row"]==child_row && envelope["stream"].is_null() && envelope["agent"]["id"]==json!(projection))));
        // A sibling's rows stay with its own Pane; its list entry feeds the nested track.
        manager.forward_subagent_projection(parent,&json!({"type":"timeline","subagentId":"sibling","epoch":"sibling-epoch","row":child_row})).await;
        assert!(drain(&mut events).iter().all(|message|!matches!(message,AgentDaemonMessage::Provider {pane_id,..} if *pane_id==projection)));
        manager
            .forward_subagent_projection(
                parent,
                &json!({"type":"upsert","subagent":{"id":"child","status":"completed"}}),
            )
            .await;
        assert!(drain(&mut events).iter().any(|message|matches!(message,AgentDaemonMessage::TurnState {pane_id,state:AgentTurnState::Idle,..} if *pane_id==projection)));
        manager
            .forward_subagent_projection(
                parent,
                &json!({"type":"upsert","subagent":{"id":"child","status":"running"}}),
            )
            .await;
        assert!(drain(&mut events).iter().any(|message|matches!(message,AgentDaemonMessage::TurnState {pane_id,state:AgentTurnState::Running,..} if *pane_id==projection)));
        manager
            .forward_subagent_projection(
                parent,
                &json!({"type":"upsert","subagent":{"id":"sibling","status":"running"}}),
            )
            .await;
        assert!(drain(&mut events).iter().any(|message|matches!(message,AgentDaemonMessage::Provider {pane_id,envelope,..} if *pane_id==projection && envelope["subagent"]["subagent"]["id"]=="sibling" && envelope["lifecycle"]=="running")));
        assert!(
            manager.runtimes.lock().await[&parent]
                .items
                .values()
                .all(|item| item.text.as_deref() != Some("finished"))
        );
        manager.close(projection).await;
        assert_eq!(manager.thread_panes.lock().await["child"], owner);
        assert!(manager.runtimes.lock().await.contains_key(&owner));
    }

    #[tokio::test]
    async fn live_messages_remain_original_and_owned_attachment_bytes_are_retained() {
        let (manager, pane) = fixture().await;
        fs::create_dir_all(&manager.uploads_root).await.unwrap();
        let path = manager.uploads_root.join("attachment");
        let bytes = b"image bytes";
        fs::write(&path, bytes).await.unwrap();
        let attachment = AgentAttachment {
            id: Uuid::now_v7(),
            name: "photo.png".into(),
            mime: "image/png".into(),
            size: bytes.len() as u64,
            sha256: {
                use sha2::{Digest, Sha256};
                Sha256::digest(bytes)
                    .iter()
                    .map(|byte| format!("{byte:02x}"))
                    .collect()
            },
        };
        db::save_agent_attachment(&manager.pool, pane, &attachment, &path)
            .await
            .unwrap();
        let foreign = AgentAttachment {
            id: Uuid::now_v7(),
            ..attachment.clone()
        };
        db::save_agent_attachment(&manager.pool, PaneId::new(), &foreign, &path)
            .await
            .unwrap();
        let prompt = manager.composer_prompt(pane, &json!({"text":"inspect", "images":[], "wireAttachments":[{"type":"uploaded_file", "id":attachment.id}]})).await.unwrap();
        assert_eq!(
            prompt,
            json!({"text":"inspect", "images":[], "wireAttachments":[{
                "type":"uploaded_file", "id":attachment.id, "fileName":attachment.name,
                "mimeType":attachment.mime, "size":attachment.size, "path":path
            }]})
        );
        assert!(manager.composer_prompt(pane, &json!({"text":"inspect", "wireAttachments":[{"type":"uploaded_file", "id":foreign.id}]})).await.is_err());
        let row = json!({"seq":1,"turnId":"turn","item":{"type":"user_message","messageId":"native-message","clientMessageId":"client-message","text":format!("사진 <stoa_attachment id=\"{}\"></stoa_attachment><stoa_attachment id=\"{}\"></stoa_attachment>",attachment.id,foreign.id)}});
        let mut envelope = event(1, json!({"type":"timeline","item":row["item"]}));
        envelope["row"] = row.clone();
        let mut events = manager.subscribe();
        manager.consume_provider_event(pane, envelope).await;
        let messages = drain(&mut events);
        assert!(messages.iter().any(|message|matches!(message,AgentDaemonMessage::Provider {envelope,..} if envelope["row"]==row && envelope.get("stoaMessageMetadata").is_none())));
        // Live messages keep their original text; the owned bytes stay stored for the Pane.
        assert_eq!(fs::read(&path).await.unwrap(), bytes);
        let _ = fs::remove_dir_all(&manager.uploads_root).await;
    }

    /// The Daemon projects the checked-in snapshots of the runtime fixture, which the runtime's
    /// own tests produce from the original manager.
    #[tokio::test]
    async fn a_message_another_agent_sent_is_not_a_user_request() {
        let (manager, pane) = fixture().await;
        let row = |id: &str, sender: Option<Value>| {
            let mut item =
                json!({"type":"user_message","messageId":id,"text":format!("{id} text")});
            if let Some(sender) = sender {
                item["sender"] = sender;
            }
            json!({"seq":1,"turnId":"turn-1","item":item})
        };
        let report = || Some(json!({"kind":"agent","name":"general-purpose","handback":true}));
        let mut snapshot = state(1);
        snapshot["timeline"]["rows"] = json!([row("request", None), row("report", report())]);
        manager
            .install_provider_snapshot(pane, snapshot)
            .await
            .unwrap();
        let mut events = manager.subscribe();
        let mut live = event(
            2,
            json!({"type":"timeline","item":row("ping", report())["item"]}),
        );
        live["row"] = row("ping", report());
        manager.consume_provider_event(pane, live).await;
        let upserts = drain(&mut events)
            .into_iter()
            .filter(|message| matches!(message, AgentDaemonMessage::ItemUpsert { .. }))
            .count();
        assert_eq!(upserts, 0);
        let runtimes = manager.runtimes.lock().await;
        let users: Vec<_> = runtimes[&pane]
            .items
            .values()
            .filter(|item| item.kind == AgentItemKind::UserMessage)
            .map(|item| item.id.as_str())
            .collect();
        assert_eq!(users, ["request"]);
    }

    #[tokio::test]
    async fn acp_recovery_keeps_a_known_completion_id_and_projects_a_missed_one() {
        let manager = test_manager().await;
        let pane = PaneId::new();
        manager
            .insert_runtime(pane, "antigravity".into(), "native-session".into())
            .await;
        manager
            .consume_provider_event(
                pane,
                event(1, json!({"type":"turn_completed","turnId":"old-uuid"})),
            )
            .await;

        let rebuilt = |sequence, turn, count| {
            let mut snapshot = state(sequence);
            snapshot["timeline"]["epoch"] = json!("after-restart");
            snapshot["completedTurns"] = json!(count);
            snapshot["lastOutcome"] = json!({
                "type":"turn_completed","turnId":turn,"replayed":true,
            });
            snapshot["turnId"] = json!(turn);
            snapshot["completionText"] = json!("Answer");
            snapshot
        };
        let mut received = manager.subscribe();
        manager
            .runtimes
            .lock()
            .await
            .get_mut(&pane)
            .unwrap()
            .recovery_pending = true;
        manager
            .install_provider_snapshot(pane, rebuilt(2, "acp:child:1", 1))
            .await
            .unwrap();
        assert!(drain(&mut received).iter().any(|message| matches!(
            message,
            AgentDaemonMessage::StatusSnapshot { turn_id: Some(id), state: AgentTurnState::Completed, .. }
            if id == "old-uuid"
        )));
        // A subsequent attach can read the same reconstructed Provider outcome again.
        manager
            .install_provider_snapshot(pane, rebuilt(3, "acp:child:1", 1))
            .await
            .unwrap();
        assert_eq!(
            manager.runtimes.lock().await[&pane]
                .navigation_turn_id()
                .as_deref(),
            Some("old-uuid"),
        );

        manager
            .runtimes
            .lock()
            .await
            .get_mut(&pane)
            .unwrap()
            .recovery_pending = true;
        let mut missed = rebuilt(4, "acp:child:2", 2);
        missed["replayedCompletedTurns"] = json!(1);
        manager
            .install_provider_snapshot(pane, missed)
            .await
            .unwrap();
        assert!(drain(&mut received).iter().any(|message| matches!(
            message,
            AgentDaemonMessage::TurnState { turn_id: Some(id), state: AgentTurnState::Completed, .. }
            if id == "acp:child:2"
        )));
        let runtimes = manager.runtimes.lock().await;
        assert_eq!(runtimes[&pane].completed_turns, 2);
        assert_eq!(
            runtimes[&pane].navigation_turn_id().as_deref(),
            Some("acp:child:2")
        );
    }

    #[tokio::test]
    async fn the_daemon_projects_the_fixture_snapshots() {
        let open = crate::wire_fixtures::open();
        let pane = crate::wire_fixtures::pane();
        let manager = test_manager().await;
        manager
            .insert_runtime(pane, "claude".into(), "native-session".into())
            .await;
        manager
            .install_provider_snapshot(pane, open["opened"].clone())
            .await
            .unwrap();
        {
            let runtimes = manager.runtimes.lock().await;
            let runtime = &runtimes[&pane];
            assert!(runtime.host_attention);
            assert_eq!(runtime.state, AgentTurnState::Idle);
            assert_eq!(runtime.thread_id, "native-session");
            assert_eq!(
                (runtime.provider_epoch.as_str(), runtime.provider_sequence),
                ("epoch", 2)
            );
            assert!(runtime.last_outcome.is_none());
        }
        manager
            .install_provider_snapshot(pane, open["completed"].clone())
            .await
            .unwrap();
        let runtimes = manager.runtimes.lock().await;
        let runtime = &runtimes[&pane];
        let turn = "instance:foreground";
        assert_eq!(runtime.state, AgentTurnState::Idle);
        assert_eq!(runtime.provider_sequence, 15);
        assert_eq!(runtime.last_outcome, Some(AgentTurnState::Completed));
        assert_eq!(runtime.last_outcome_turn_id.as_deref(), Some(turn));
        assert_eq!(runtime.turn_id.as_deref(), Some(turn));
        let answer = &runtime.items[&format!("stoa-answer:{turn}")];
        assert_eq!(answer.kind, AgentItemKind::FinalAnswer);
        assert_eq!(answer.text.as_deref(), Some("All done now"));
        let message = &runtime.items["request"];
        assert_eq!(message.kind, AgentItemKind::UserMessage);
        assert_eq!(
            (message.turn_id.as_str(), message.text.as_deref()),
            (turn, Some("Do it"))
        );
    }

    /// The Daemon projects the checked-in Host events of one turn into the status, items and
    /// the Host attentions it delivers.
    #[tokio::test]
    async fn the_daemon_projects_the_fixture_turn_events() {
        let ended_at = 1_796_119_217_123_i64;
        let open = crate::wire_fixtures::open();
        let events = crate::wire_fixtures::host_events();
        let pane = crate::wire_fixtures::pane();
        let manager = test_manager().await;
        manager
            .insert_runtime(pane, "claude".into(), "native-session".into())
            .await;
        manager
            .install_provider_snapshot(pane, open["opened"].clone())
            .await
            .unwrap();
        let mut received = manager.subscribe();
        for name in [
            "turnStarted",
            "userMessage",
            "permissionAttention",
            "permissionRequested",
            "permissionResolved",
            "turnCompleted",
            "finishedAttention",
            "attentionCleared",
        ] {
            let mut envelope = events[name].clone();
            if matches!(name, "turnStarted" | "permissionRequested") {
                envelope["agent"]["activeTurn"] =
                    json!({"turnId":"instance:foreground","startedAt":"2026-01-01T00:00:00.123Z"});
            }
            if name == "turnCompleted" {
                envelope["event"]["completedAt"] = json!(ended_at);
            }
            manager.consume_provider_event(pane, envelope).await;
        }
        let turn = "instance:foreground";
        let messages = drain(&mut received);
        // Every envelope reaches the Web unchanged, in order.
        let relayed = messages
            .iter()
            .filter_map(|message| match message {
                AgentDaemonMessage::Provider { envelope, .. } => envelope["sequence"].as_u64(),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(relayed, [4, 5, 8, 10, 12, 14, 15, 16]);
        let projected = messages
            .into_iter()
            .filter(|message| !matches!(message, AgentDaemonMessage::Provider { .. }))
            .collect::<Vec<_>>();
        assert!(
            matches!(
                projected.as_slice(),
                [
                    AgentDaemonMessage::TurnState { turn_id: Some(started), state: AgentTurnState::Running, .. },
                    AgentDaemonMessage::ItemUpsert { item: message, .. },
                    AgentDaemonMessage::Attention { reason: AgentAttentionReason::Permission, request_id: Some(asked), preview: Some(question), turn_id: Some(asking), .. },
                    AgentDaemonMessage::ItemUpsert { item: approval, .. },
                    AgentDaemonMessage::StatusSnapshot { pending_question: Some(AgentPendingQuestion { since: None }), .. },
                    AgentDaemonMessage::AttentionResolved { request_id: resolved, .. },
                    AgentDaemonMessage::StatusSnapshot { pending_question: None, .. },
                    AgentDaemonMessage::ItemUpsert { item: answer, .. },
                    AgentDaemonMessage::TurnState { turn_id: Some(completed), state: AgentTurnState::Completed, completed_at: Some(at), .. },
                    AgentDaemonMessage::Attention { reason: AgentAttentionReason::Finished, preview: Some(finished), turn_id: Some(finishing), request_id: None, .. },
                    AgentDaemonMessage::AttentionCleared { .. },
                ] if started == turn
                    && message.kind == AgentItemKind::UserMessage && message.id == "request"
                    && asked == "approve-shell" && question == "Run tests" && asking == turn
                    && approval.kind == AgentItemKind::Approval && approval.id == "approve-shell"
                        && approval.title.as_deref() == Some("Run tests")
                    && resolved == "approve-shell"
                    && answer.kind == AgentItemKind::FinalAnswer
                        && answer.text.as_deref() == Some("All done now")
                    && completed == turn && *at == ended_at && finished == "All done now" && finishing == turn
            ),
            "{projected:#?}"
        );
        for (sequence, replayed_time) in [(17, json!(ended_at + 1)), (18, Value::Null)] {
            let mut replay = events["turnCompleted"].clone();
            replay["sequence"] = json!(sequence);
            replay["event"]["completedAt"] = replayed_time;
            manager.consume_provider_event(pane, replay).await;
            assert!(drain(&mut received).iter().any(|message| matches!(
                message,
                AgentDaemonMessage::TurnState { completed_at: Some(at), .. } if *at == ended_at
            )));
        }
        let snapshot = manager
            .runtimes
            .lock()
            .await
            .get_mut(&pane)
            .unwrap()
            .status_snapshot(pane);
        let running = projected
            .iter()
            .find(|event| {
                matches!(
                    event,
                    AgentDaemonMessage::TurnState {
                        state: AgentTurnState::Running,
                        ..
                    }
                )
            })
            .unwrap()
            .clone();
        let waiting = projected
            .iter()
            .find(|event| matches!(event, AgentDaemonMessage::StatusSnapshot { .. }))
            .unwrap()
            .clone();
        let live = projected
            .into_iter()
            .find(|event| {
                matches!(
                    event,
                    AgentDaemonMessage::TurnState {
                        completed_at: Some(_),
                        ..
                    }
                )
            })
            .unwrap();
        manager.set_fixture_host_key();
        for (event, header, field, time) in [
            (
                running,
                "stoa-agent-running-since",
                "runningSince",
                1_767_225_600_123,
            ),
            (
                waiting,
                "stoa-agent-running-since",
                "runningSince",
                1_767_225_600_123,
            ),
            (live, "stoa-agent-completed-at", "completedAt", ended_at),
            (snapshot, "stoa-agent-completed-at", "completedAt", ended_at),
        ] {
            for supported in [false, true] {
                let frames = crate::agent_sealed::AgentSealedRoute::shared(|name| {
                    supported && name == header
                })
                .events(event.clone(), &manager, true, None)
                .unwrap();
                let [frame] = frames.as_slice() else {
                    panic!("expected one Host-global frame")
                };
                let frame: Value = serde_json::from_str(frame).unwrap();
                assert_eq!(frame.get(field), supported.then(|| json!(time)).as_ref());
                assert!(frame["sealed"].is_string());
            }
        }
    }
}
