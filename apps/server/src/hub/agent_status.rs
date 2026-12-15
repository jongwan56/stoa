//! Agent turn status and outcome persistence, and the notifications they trigger.
use super::*;

/// Agent outcomes with whether the Host's attention has been cleared since each one. the Host keeps one
/// attention per agent: a turn that ends while it is still uncleared raises none of its own, and
/// one clear reads every turn before it. So an outcome is read when no attention was raised since
/// the last clear and the clear followed its own attention, or the outcome itself when the Host
/// raised none for it. Unread events older than the last clear were left by Servers that read one
/// event at a time.
macro_rules! agent_outcome_select {
    () => {
        concat!(
            "SELECT outcome.*, pane.notification_mode AS notification_mode, COALESCE(
        CASE WHEN own.created_at IS NULL THEN outcome.updated_at <= cleared.at
             ELSE own.read_at IS NOT NULL END
        AND NOT EXISTS (SELECT 1 FROM agent_completion_events AS raised
            WHERE raised.pane_id = outcome.pane_id AND raised.read_at IS NULL
              AND raised.event_key NOT LIKE ",
            crate::notification_ledger::question_key_pattern!(),
            "
              AND raised.created_at >= COALESCE(cleared.at, '')),
        0) AS attention_read,
        own.handled_at IS NOT NULL AS handled
    FROM agent_outcomes AS outcome
    JOIN panes AS pane ON pane.id = outcome.pane_id
    LEFT JOIN agent_completion_events AS own USING (pane_id, event_key)
    LEFT JOIN (SELECT pane_id, MAX(read_at) AS at FROM agent_completion_events
        WHERE event_key NOT LIKE ",
            crate::notification_ledger::question_key_pattern!(),
            " GROUP BY pane_id) AS cleared
        ON cleared.pane_id = outcome.pane_id"
        )
    };
}

#[derive(Clone)]
pub(super) struct AgentStatusRecord {
    public: AgentPaneStatus,
    reported_state: AgentTurnState,
    stream_epoch: Uuid,
    runtime_sequence: u64,
    turn_id: Option<String>,
}

impl AgentStatusRecord {
    /// Whether the Agent counts as running for `/api/versions`: a turn runs or it recovers one.
    fn active(&self) -> bool {
        matches!(
            self.reported_state,
            AgentTurnState::Running | AgentTurnState::Recovering
        )
    }
}

impl Hub {
    /// Wakes when a notification event is created or becomes read.
    pub fn subscribe_completions(&self) -> tokio::sync::watch::Receiver<u64> {
        self.completions.subscribe()
    }

    /// Whether the Agent whose turn `event_key` names still waits on background work it will
    /// wake for: its answer arrived, but its work goes on. It turns false once a later turn runs
    /// or the work ends, so an event delivered or replayed after that reads as finished.
    pub async fn waits_on_background(&self, pane_id: PaneId, event_key: &str) -> bool {
        let statuses = self.agent_statuses.read().await;
        let Some(record) = statuses.get(&pane_id) else {
            return false;
        };
        if record.public.background_tasks.is_empty() {
            return false;
        }
        match record.public.state {
            AgentTurnState::Completed => record.public.completion_key.as_deref() == Some(event_key),
            // The attention can arrive before the report that the turn ended.
            AgentTurnState::Running | AgentTurnState::Recovering => {
                record.turn_id.as_deref() == Some(event_key)
            }
            AgentTurnState::Idle => true,
            AgentTurnState::Failed | AgentTurnState::Interrupted | AgentTurnState::Unavailable => {
                false
            }
        }
    }

    /// Running and recovering are live states; the durable outcome ledger holds only ended turns.
    pub(crate) async fn active_agent_panes(&self) -> Vec<PaneId> {
        self.agent_statuses
            .read()
            .await
            .values()
            .filter(|record| record.active())
            .map(|record| record.public.pane_id)
            .collect()
    }

    /// Tells clients that the Pane's Host now runs a different number of active Agents.
    async fn active_agents_changed(&self, pane: PaneId) {
        match crate::panes::pane_daemon(&self.pool, pane).await {
            Ok(daemon_id) => self.versions_changed(Some(daemon_id)),
            // A removed Pane leaves with a layout change, which clients follow anyway.
            Err(crate::AppError::NotFound) => {}
            Err(error) => {
                tracing::error!(%error, %pane, "Host of an Agent whose activity changed is unknown")
            }
        }
    }

    pub async fn agent_statuses(&self) -> Vec<AgentPaneStatus> {
        let statuses = self.agent_statuses.read().await;
        let mut by_pane = HashMap::new();
        match sqlx::query(concat!(
            agent_outcome_select!(),
            " ORDER BY outcome.pane_id"
        ))
        .fetch_all(&self.pool)
        .await
        {
            Ok(rows) => {
                for row in rows {
                    let Ok(pane_id) = row.try_get::<String, _>("pane_id").and_then(|value| {
                        value
                            .parse()
                            .map_err(|error| sqlx::Error::Decode(Box::new(error)))
                    }) else {
                        continue;
                    };
                    let Ok(state) = row
                        .try_get::<String, _>("state")
                        .ok()
                        .and_then(|value| crate::sql_text::parse(&value))
                        .ok_or(())
                    else {
                        continue;
                    };
                    let Ok(notifications) = row
                        .try_get::<String, _>("notification_mode")
                        .ok()
                        .and_then(|value| crate::sql_text::parse(&value))
                        .ok_or(())
                    else {
                        continue;
                    };
                    by_pane.insert(
                        pane_id,
                        AgentPaneStatus {
                            notification_cursor: None,
                            pane_id,
                            state,
                            pending_question: false,
                            running_since: None,
                            pending_question_since: None,
                            completion_key: Some(row.get("event_key")),
                            completion_turn_id: row.get("turn_id"),
                            completed_at: row.get("completed_at"),
                            read: row.get("attention_read"),
                            handled: row.get("handled"),
                            notifications,
                            background_tasks: Vec::new(),
                            host_update: None,
                        },
                    );
                }
            }
            Err(error) => tracing::error!(%error, "Durable Agent outcomes could not be loaded"),
        }
        for record in statuses.values() {
            if record.public.state != AgentTurnState::Idle
                || !by_pane.contains_key(&record.public.pane_id)
            {
                by_pane.insert(record.public.pane_id, record.public.clone());
            } else if let Some(entry) = by_pane.get_mut(&record.public.pane_id) {
                entry.host_update = record.public.host_update.clone();
            }
        }
        // A new response can outlive the relay or arrive before the first runtime snapshot.
        if let Ok(panes) = sqlx::query_scalar::<_, String>(
            "SELECT DISTINCT pane_id FROM notification_receipts WHERE read_at IS NULL",
        )
        .fetch_all(&self.pool)
        .await
        {
            for pane in panes.into_iter().filter_map(|id| id.parse::<PaneId>().ok()) {
                by_pane
                    .entry(pane)
                    .or_insert_with(|| idle_notification_status(pane, AgentNotificationMode::All));
            }
        }
        // Keep non-default notification modes visible across bootstrap and Server restarts even
        // while an Agent Pane is idle with no outcome or live status record yet.
        match sqlx::query_as::<_, (String, String)>(
            "SELECT id, notification_mode FROM panes WHERE notification_mode != 'all'
             AND json_extract(structure_json, '$.type') = 'rootAgent'",
        )
        .fetch_all(&self.pool)
        .await
        {
            Ok(rows) => {
                for (raw_id, raw_mode) in rows {
                    let Ok(pane) = raw_id.parse::<PaneId>() else {
                        tracing::error!(raw_id, "Invalid Pane ID in pane notification mode query");
                        continue;
                    };
                    let Some(mode) = crate::sql_text::parse::<AgentNotificationMode>(&raw_mode)
                    else {
                        tracing::error!(%pane, raw_mode, "Invalid stored Pane notification mode");
                        continue;
                    };
                    by_pane
                        .entry(pane)
                        .and_modify(|status| status.notifications = mode)
                        .or_insert_with(|| idle_notification_status(pane, mode));
                }
            }
            Err(error) => {
                tracing::error!(%error, "Pane notification modes could not be loaded");
            }
        }
        let mut statuses = by_pane.into_values().collect::<Vec<_>>();
        statuses.sort_unstable_by_key(|status| status.pane_id);
        statuses
    }

    pub async fn receipts_changed(&self, pane: PaneId) -> Result<(), sqlx::Error> {
        self.completions.send_modify(|v| *v = v.wrapping_add(1));
        let records = self.agent_statuses.read().await;
        let status = match records.get(&pane) {
            Some(r) => Some(r.public.clone()),
            None => self.load_agent_outcome(pane).await,
        };
        drop(records);
        let status = match status {
            Some(status) => Some(status),
            None => {
                let mut conn = self.pool.acquire().await?;
                crate::notification_ledger::pane_notification_mode(&mut conn, pane)
                    .await?
                    .map(|mode| idle_notification_status(pane, mode))
            }
        };
        if let Some(status) = status {
            self.send(ServerMessage::AgentStatus { status });
        }
        Ok(())
    }

    /// Updates a Root Agent Pane's notification delivery mode and broadcasts the updated status.
    /// Returns `None` if the Pane no longer exists.
    pub async fn set_pane_notifications(
        &self,
        pane: PaneId,
        notifications: AgentNotificationMode,
    ) -> Result<Option<AgentPaneStatus>, sqlx::Error> {
        let mut statuses = self.agent_statuses.write().await;
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let updated = sqlx::query("UPDATE panes SET notification_mode = ? WHERE id = ?")
            .bind(crate::sql_text::text(notifications))
            .bind(pane.to_string())
            .execute(&mut *tx)
            .await?
            .rows_affected();
        if updated == 0 {
            return Ok(None);
        }
        let outcome = if statuses.contains_key(&pane) {
            None
        } else {
            load_agent_outcome_on(&mut tx, pane).await?
        };
        tx.commit().await?;
        let status = match statuses.get_mut(&pane) {
            Some(record) => {
                record.public.notifications = notifications;
                record.public.clone()
            }
            None => outcome.unwrap_or_else(|| idle_notification_status(pane, notifications)),
        };
        drop(statuses);
        self.send(ServerMessage::AgentStatus {
            status: status.clone(),
        });
        Ok(Some(status))
    }

    pub async fn remove_agent_status(&self, pane_id: PaneId) {
        // Its Pane is gone with it, and clients follow that layout change.
        self.agent_statuses.write().await.remove(&pane_id);
        if let Err(error) = sqlx::query("DELETE FROM agent_completion_events WHERE pane_id = ?")
            .bind(pane_id.to_string())
            .execute(&self.pool)
            .await
        {
            tracing::error!(%error, %pane_id, "Durable Agent status could not be removed");
        }
        if let Err(error) = sqlx::query("DELETE FROM agent_outcomes WHERE pane_id = ?")
            .bind(pane_id.to_string())
            .execute(&self.pool)
            .await
        {
            tracing::error!(%error, %pane_id, "Durable Agent outcome could not be removed");
        }
    }

    /// The user is done with the Pane's finished, failed or interrupted turn `completion_key`, or
    /// takes that back, and every client sees the new status. `None` when the Pane no longer shows
    /// that outcome.
    pub async fn handle_agent_outcome(
        &self,
        pane: PaneId,
        completion_key: &str,
        handled: bool,
        bundle: Option<Uuid>,
    ) -> Result<Option<AgentPaneStatus>, sqlx::Error> {
        let mut statuses = self.agent_statuses.write().await;
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let Some(shown) = load_agent_outcome_on(&mut tx, pane).await? else {
            return Ok(None);
        };
        if shown.completion_key.as_deref() != Some(completion_key) {
            return Ok(None);
        }
        let personal_read = if handled && let Some(bundle) = bundle {
            crate::notification_ledger::acknowledge(&mut tx, pane, bundle, i64::MAX).await?
        } else {
            false
        };
        let read = crate::notification_ledger::handle_finished(
            &mut tx,
            pane,
            completion_key,
            shown.completion_turn_id.as_deref(),
            handled,
        )
        .await?;
        let Some(outcome) = load_agent_outcome_on(&mut tx, pane).await? else {
            return Ok(None);
        };
        tx.commit().await?;
        let status = match statuses.get_mut(&pane) {
            Some(record) if is_terminal_agent_state(record.public.state) => {
                record.public = AgentPaneStatus {
                    background_tasks: record.public.background_tasks.clone(),
                    host_update: record.public.host_update.clone(),
                    ..outcome
                };
                record.public.clone()
            }
            _ => outcome,
        };
        drop(statuses);
        self.send(ServerMessage::AgentStatus {
            status: status.clone(),
        });
        // The Desktop feed and Push recall the notifications handling read.
        if read || personal_read {
            self.completions
                .send_modify(|value| *value = value.wrapping_add(1));
        }
        Ok(Some(status))
    }

    /// Marks the Pane's finished, failed or interrupted turn `completion_key` read or unread for
    /// `bundle` and broadcasts the updated status so every device of that person stays in sync.
    /// `None` when the Pane no longer shows that outcome.
    pub async fn set_agent_outcome_read(
        &self,
        pane: PaneId,
        completion_key: &str,
        read: bool,
        bundle: Uuid,
    ) -> Result<Option<AgentPaneStatus>, sqlx::Error> {
        let mut statuses = self.agent_statuses.write().await;
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let Some(shown) = load_agent_outcome_on(&mut tx, pane).await? else {
            return Ok(None);
        };
        if shown.completion_key.as_deref() != Some(completion_key) {
            return Ok(None);
        }
        let recalled = crate::notification_ledger::set_outcome_read(
            &mut tx,
            pane,
            completion_key,
            bundle,
            read,
        )
        .await?;
        let Some(outcome) = load_agent_outcome_on(&mut tx, pane).await? else {
            return Ok(None);
        };
        tx.commit().await?;
        let status = match statuses.get_mut(&pane) {
            Some(record) if is_terminal_agent_state(record.public.state) => {
                record.public = AgentPaneStatus {
                    background_tasks: record.public.background_tasks.clone(),
                    host_update: record.public.host_update.clone(),
                    ..outcome
                };
                record.public.clone()
            }
            _ => outcome,
        };
        drop(statuses);
        self.send(ServerMessage::AgentStatus {
            status: status.clone(),
        });
        if recalled {
            self.completions
                .send_modify(|value| *value = value.wrapping_add(1));
        }
        Ok(Some(status))
    }

    /// Persists what `message` changes and publishes the new status. Says which Pane got a new
    /// finished or error notification and whether a question notification was created; the Host's
    /// attention alone creates them.
    pub(super) async fn persist_agent_message(
        &self,
        message: &AgentDaemonMessage,
    ) -> Result<(Option<PaneId>, bool), sqlx::Error> {
        // Token/tool output is not durable Server data and must not acquire a SQLite writer.
        if !agent_message_is_durable(message) {
            return Ok((None, false));
        }
        let pane = message.pane_id();
        let mut statuses = self.agent_statuses.write().await;
        let previous = statuses.get(&pane);
        let was_active = previous.is_some_and(AgentStatusRecord::active);
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let mut created = crate::attention_notifications::AttentionCreated::default();
        let mut cleared = false;
        let mut question_read = false;
        match message {
            AgentDaemonMessage::Attention { .. } => {
                created = crate::attention_notifications::observe_on(&mut tx, message).await?;
            }
            AgentDaemonMessage::AttentionCleared { .. } => {
                cleared = crate::notification_ledger::read_finished(&mut tx, pane).await?;
            }
            AgentDaemonMessage::AttentionResolved { request_id, .. } => {
                question_read =
                    crate::notification_ledger::read_question(&mut tx, pane, request_id).await?;
            }
            _ => {}
        }
        let update = self
            .prepare_agent_status(message, previous, &mut tx)
            .await?;
        let current = update.as_ref().map(|(record, _)| record).or(previous);
        let expired = self
            .expire_agent_questions(message, current, &mut tx)
            .await?;
        let idle_status = if current.is_none() && (created.completion || created.question) {
            match load_agent_outcome_on(&mut tx, pane).await? {
                Some(status) => Some(status),
                None => crate::notification_ledger::pane_notification_mode(&mut tx, pane)
                    .await?
                    .map(|mode| idle_notification_status(pane, mode)),
            }
        } else {
            None
        };
        tx.commit().await?;
        let mut next = update
            .as_ref()
            .map(|(record, _)| record.clone())
            .or_else(|| previous.cloned());
        // the Host's attention decides whether the finished turn the status shows is read: a clear
        // reads it, and an attention raised again after a clear makes it unread. The live
        // background work stays as it was.
        let mut outcome_changed = false;
        if (cleared || created.completion)
            && let Some(record) = next.as_mut()
            && is_terminal_agent_state(record.public.state)
            && let Some(outcome) = self.load_agent_outcome(pane).await
            && let outcome = (AgentPaneStatus {
                background_tasks: record.public.background_tasks.clone(),
                host_update: record.public.host_update.clone(),
                ..outcome
            })
            && outcome != record.public
        {
            record.public = outcome;
            outcome_changed = true;
        }
        if let Some(record) = next.as_ref()
            && (update.as_ref().is_some_and(|(_, changed)| *changed)
                || outcome_changed
                || created.completion
                || created.question
                || question_read
                || expired)
        {
            self.send(ServerMessage::AgentStatus {
                status: record.public.clone(),
            });
        }
        if let Some(status) = idle_status {
            self.send(ServerMessage::AgentStatus { status });
        }
        let is_active = next.as_ref().is_some_and(AgentStatusRecord::active);
        if let Some(record) = next {
            statuses.insert(pane, record);
        }
        drop(statuses);
        if was_active != is_active {
            self.active_agents_changed(pane).await;
        }
        // The Desktop feed shows new events and recalls the ones that became read.
        if created.completion || created.question || cleared || question_read || expired {
            self.completions
                .send_modify(|value| *value = value.wrapping_add(1));
        }
        Ok((created.completion.then_some(pane), created.question))
    }

    /// Closes the question notifications a turn change leaves unanswerable: a running turn closes
    /// those of earlier turns and a turn that ended closes them all. Says whether any were open.
    async fn expire_agent_questions(
        &self,
        message: &AgentDaemonMessage,
        current: Option<&AgentStatusRecord>,
        connection: &mut sqlx::SqliteConnection,
    ) -> Result<bool, sqlx::Error> {
        let (epoch, sequence, state, turn_id) = match message {
            AgentDaemonMessage::TurnState {
                stream_epoch,
                runtime_sequence,
                state,
                turn_id,
                ..
            }
            | AgentDaemonMessage::StatusSnapshot {
                stream_epoch,
                runtime_sequence,
                state,
                turn_id,
                ..
            } => (*stream_epoch, *runtime_sequence, *state, turn_id.as_deref()),
            AgentDaemonMessage::Snapshot { snapshot, .. } => (
                snapshot.stream_epoch,
                snapshot.runtime_sequence,
                snapshot.state,
                snapshot.turn_id.as_deref(),
            ),
            _ => return Ok(false),
        };
        // A stale message must not close the questions of a newer turn.
        if current.is_some_and(|status| {
            status.stream_epoch == epoch && status.runtime_sequence > sequence
        }) {
            return Ok(false);
        }
        let pane = message.pane_id();
        match state {
            AgentTurnState::Running => {
                crate::notification_ledger::expire_questions(connection, pane, turn_id).await
            }
            AgentTurnState::Idle
            | AgentTurnState::Completed
            | AgentTurnState::Failed
            | AgentTurnState::Interrupted => {
                crate::notification_ledger::expire_questions(connection, pane, None).await
            }
            AgentTurnState::Recovering | AgentTurnState::Unavailable => Ok(false),
        }
    }

    async fn prepare_agent_status(
        &self,
        message: &AgentDaemonMessage,
        previous: Option<&AgentStatusRecord>,
        connection: &mut sqlx::SqliteConnection,
    ) -> Result<Option<(AgentStatusRecord, bool)>, sqlx::Error> {
        let (
            pane_id,
            stream_epoch,
            runtime_sequence,
            turn_id,
            state,
            completed_at,
            running_since,
            pending_question,
            background_tasks,
            host_update,
        ) = match message {
            AgentDaemonMessage::Snapshot {
                pane_id, snapshot, ..
            } => (
                *pane_id,
                snapshot.stream_epoch,
                snapshot.runtime_sequence,
                snapshot.turn_id.clone(),
                snapshot.state,
                None,
                None,
                None,
                None,
                None,
            ),
            AgentDaemonMessage::TurnState {
                pane_id,
                stream_epoch,
                runtime_sequence,
                turn_id,
                state,
                completed_at,
                running_since,
            } => (
                *pane_id,
                *stream_epoch,
                *runtime_sequence,
                turn_id.clone(),
                *state,
                *completed_at,
                *running_since,
                None,
                None,
                None,
            ),
            AgentDaemonMessage::StatusSnapshot {
                pane_id,
                stream_epoch,
                runtime_sequence,
                turn_id,
                state,
                completed_at,
                running_since,
                pending_question,
                background_tasks,
                host_update,
            } => (
                *pane_id,
                *stream_epoch,
                *runtime_sequence,
                turn_id.clone(),
                *state,
                *completed_at,
                *running_since,
                Some(*pending_question),
                Some(background_tasks.clone()),
                Some(host_update.clone()),
            ),
            _ => return Ok(None),
        };
        if previous.as_ref().is_some_and(|record| {
            record.stream_epoch == stream_epoch && record.runtime_sequence >= runtime_sequence
        }) {
            return Ok(None);
        }
        let Some(notifications) =
            crate::notification_ledger::pane_notification_mode(connection, pane_id).await?
        else {
            return Ok(None);
        };
        let mut status = AgentPaneStatus {
            notification_cursor: None,
            pane_id,
            state,
            pending_question: false,
            running_since: None,
            pending_question_since: None,
            completion_key: None,
            completion_turn_id: None,
            completed_at: None,
            read: false,
            handled: false,
            notifications,
            background_tasks: Vec::new(),
            host_update: None,
        };
        persist_agent_status_on(
            connection,
            pane_id,
            stream_epoch,
            runtime_sequence,
            turn_id.as_deref(),
            state,
            completed_at,
        )
        .await?;
        // Idle and recovery describe the connection to an existing session. Its last result
        // remains visible until a new turn actually runs or finishes.
        let show_previous_outcome =
            matches!(state, AgentTurnState::Idle | AgentTurnState::Recovering);
        if is_terminal_agent_state(state) || show_previous_outcome {
            if let Some(durable) = load_agent_outcome_on(connection, pane_id).await? {
                status = durable;
            } else if show_previous_outcome
                && let Some(record) = previous.filter(|r| is_terminal_agent_state(r.public.state))
            {
                status = AgentPaneStatus {
                    notifications,
                    ..record.public.clone()
                };
            }
        }
        if state == AgentTurnState::Running {
            let same_turn = previous.filter(|record| {
                record.reported_state == AgentTurnState::Running
                    && record.stream_epoch == stream_epoch
                    && record.turn_id == turn_id
            });
            // Projected subagents and older Daemons can report a live start without a clock.
            // A snapshot by itself never establishes a new start time.
            status.running_since = running_since
                .or_else(|| same_turn.and_then(|record| record.public.running_since))
                .or_else(|| {
                    matches!(message, AgentDaemonMessage::TurnState { .. }).then(|| {
                        i64::try_from(
                            std::time::SystemTime::now()
                                .duration_since(std::time::UNIX_EPOCH)
                                .expect("system clock predates Unix epoch")
                                .as_millis(),
                        )
                        .expect("Unix milliseconds fit in i64")
                    })
                });
            if let Some(question) = pending_question {
                status.pending_question = question.is_some();
                status.pending_question_since = question.and_then(|question| question.since);
            } else if let Some(previous) = same_turn {
                status.pending_question = previous.public.pending_question;
                status.pending_question_since = previous.public.pending_question_since;
            }
        }
        // Only a status snapshot reports the background work and outdated Host status; both end
        // with their runtime's epoch.
        status.background_tasks = background_tasks.unwrap_or_else(|| {
            previous
                .filter(|record| record.stream_epoch == stream_epoch)
                .map(|record| record.public.background_tasks.clone())
                .unwrap_or_default()
        });
        status.host_update = host_update.unwrap_or_else(|| {
            previous
                .filter(|record| record.stream_epoch == stream_epoch)
                .and_then(|record| record.public.host_update.clone())
        });
        let changed = previous
            .as_ref()
            .is_none_or(|record| record.public != status);
        let turn_id = if show_previous_outcome && is_terminal_agent_state(status.state) {
            status.completion_turn_id.clone()
        } else {
            turn_id
        };
        Ok(Some((
            AgentStatusRecord {
                public: status,
                reported_state: state,
                stream_epoch,
                runtime_sequence,
                turn_id,
            },
            changed,
        )))
    }

    async fn load_agent_outcome(&self, pane_id: PaneId) -> Option<AgentPaneStatus> {
        let result = async {
            let mut connection = self.pool.acquire().await?;
            load_agent_outcome_on(&mut connection, pane_id).await
        }
        .await;
        match result {
            Ok(outcome) => outcome,
            Err(error) => {
                tracing::error!(%pane_id, kind=crate::error::database_error_kind(&error), "Durable Agent outcome could not be loaded");
                None
            }
        }
    }
}

fn idle_notification_status(
    pane_id: PaneId,
    notifications: AgentNotificationMode,
) -> AgentPaneStatus {
    AgentPaneStatus {
        pane_id,
        notification_cursor: None,
        state: AgentTurnState::Idle,
        pending_question: false,
        running_since: None,
        pending_question_since: None,
        completion_key: None,
        completion_turn_id: None,
        completed_at: None,
        read: false,
        handled: false,
        notifications,
        background_tasks: Vec::new(),
        host_update: None,
    }
}

async fn load_agent_outcome_on(
    connection: &mut sqlx::SqliteConnection,
    pane_id: PaneId,
) -> Result<Option<AgentPaneStatus>, sqlx::Error> {
    let row = sqlx::query(concat!(
        agent_outcome_select!(),
        " WHERE outcome.pane_id = ?"
    ))
    .bind(pane_id.to_string())
    .fetch_optional(connection)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let state = crate::sql_text::parse(row.try_get::<String, _>("state")?.as_str())
        .ok_or_else(|| sqlx::Error::Protocol("invalid Agent outcome state".into()))?;
    let notifications =
        crate::sql_text::parse(row.try_get::<String, _>("notification_mode")?.as_str())
            .ok_or_else(|| sqlx::Error::Protocol("invalid pane notification mode".into()))?;
    Ok(Some(AgentPaneStatus {
        notification_cursor: None,
        pane_id,
        state,
        pending_question: false,
        running_since: None,
        pending_question_since: None,
        completion_key: Some(row.get("event_key")),
        completion_turn_id: row.get("turn_id"),
        completed_at: row.get("completed_at"),
        read: row.get("attention_read"),
        handled: row.get("handled"),
        notifications,
        background_tasks: Vec::new(),
        host_update: None,
    }))
}

/// Keeps the Pane's last finished, failed or interrupted outcome until a new turn starts. It does
/// not notify; the Host's attention does.
async fn persist_agent_status_on(
    connection: &mut sqlx::SqliteConnection,
    pane_id: PaneId,
    stream_epoch: Uuid,
    runtime_sequence: u64,
    turn_id: Option<&str>,
    state: AgentTurnState,
    completed_at: Option<i64>,
) -> Result<(), sqlx::Error> {
    if state == AgentTurnState::Running {
        sqlx::query("DELETE FROM agent_outcomes WHERE pane_id = ?")
            .bind(pane_id.to_string())
            .execute(&mut *connection)
            .await?;
        return Ok(());
    }
    if !is_terminal_agent_state(state) {
        return Ok(());
    }
    let event_key = turn_id
        .map(str::to_owned)
        .unwrap_or_else(|| format!("{stream_epoch}:{runtime_sequence}"));
    let changed: bool = sqlx::query_scalar(
        "SELECT NOT EXISTS (SELECT 1 FROM agent_outcomes WHERE pane_id=? AND event_key=?)",
    )
    .bind(pane_id.to_string())
    .bind(&event_key)
    .fetch_one(&mut *connection)
    .await?;
    if changed {
        crate::notification_ledger::finish_requests(connection, pane_id, &event_key).await?;
    }
    sqlx::query(
        "INSERT INTO agent_outcomes(
                pane_id, state, event_key, turn_id, stream_epoch, runtime_sequence, completed_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(pane_id) DO UPDATE SET
                state = excluded.state,
                event_key = excluded.event_key,
                turn_id = excluded.turn_id,
                stream_epoch = excluded.stream_epoch,
                runtime_sequence = excluded.runtime_sequence,
                completed_at = CASE WHEN agent_outcomes.event_key = excluded.event_key
                    THEN COALESCE(agent_outcomes.completed_at, excluded.completed_at)
                    ELSE excluded.completed_at END,
                -- When the Server recorded the outcome, for the notification ledger.
                updated_at = CASE WHEN agent_outcomes.event_key = excluded.event_key
                    THEN agent_outcomes.updated_at
                    ELSE strftime('%Y-%m-%dT%H:%M:%fZ', 'now') END",
    )
    .bind(pane_id.to_string())
    .bind(crate::sql_text::text(state))
    .bind(&event_key)
    .bind(turn_id)
    .bind(stream_epoch.to_string())
    .bind(i64::try_from(runtime_sequence).unwrap_or(i64::MAX))
    .bind(completed_at)
    .execute(&mut *connection)
    .await?;
    if changed {
        // Even an interruption or a finish the Host did not notify has personal read state.
        sqlx::query(concat!(
            crate::notification_ledger::eligible_devices!(),
            "INSERT OR IGNORE INTO notification_receipts(pane_id,event_key,bundle_id,outcome,read_at)
            SELECT DISTINCT ?1,?2,d.bundle_id,1,(SELECT MAX(r.read_at) FROM notification_receipts r
                JOIN agent_completion_events e USING(pane_id,event_key)
                WHERE r.pane_id=?1 AND r.bundle_id=d.bundle_id AND NOT r.outcome AND e.event_key NOT LIKE 'question:%'
                  AND (e.event_key=?2 OR e.turn_id=?3))
            FROM eligible d"
        ))
        .bind(pane_id.to_string())
        .bind(&event_key)
        .bind(turn_id)
        .execute(&mut *connection)
        .await?;
    }
    Ok(())
}

fn agent_message_is_durable(message: &AgentDaemonMessage) -> bool {
    match message {
        AgentDaemonMessage::Snapshot { .. }
        | AgentDaemonMessage::TurnState { .. }
        | AgentDaemonMessage::StatusSnapshot { .. } => true,
        AgentDaemonMessage::ItemUpsert { item, .. } => {
            item.kind == stoa_protocol::AgentItemKind::FinalAnswer
                && item.status == stoa_protocol::AgentItemStatus::Completed
        }
        AgentDaemonMessage::AttentionResolved { .. }
        | AgentDaemonMessage::Attention { .. }
        | AgentDaemonMessage::AttentionCleared { .. } => true,
        _ => false,
    }
}

fn is_terminal_agent_state(state: AgentTurnState) -> bool {
    matches!(
        state,
        AgentTurnState::Completed | AgentTurnState::Failed | AgentTurnState::Interrupted
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::harness::agent_pane;

    #[tokio::test]
    async fn agent_statuses_are_global_and_completion_is_emitted_once_per_turn_event() {
        let (_pool, hub, _, pane_id) = agent_pane().await;
        let stream_epoch = Uuid::now_v7();
        let mut global_messages = hub.subscribe();
        let completed = AgentDaemonMessage::TurnState {
            running_since: None,
            completed_at: None,
            pane_id,
            stream_epoch,
            runtime_sequence: 12,
            turn_id: Some("turn-1".into()),
            state: AgentTurnState::Completed,
        };
        // the Host's attention for the finished turn is what notifies.
        let finished = serde_json::json!({
            "type": "attention", "paneId": pane_id, "streamEpoch": stream_epoch,
            "runtimeSequence": 13, "reason": "finished", "turnId": "turn-1", "timestamp": "a"
        })
        .to_string();

        let outcome = hub
            .route_agent_from_daemon(serde_json::to_string(&completed).unwrap())
            .await;
        let first = hub.route_agent_from_daemon(finished.clone()).await;
        let duplicate = hub.route_agent_from_daemon(finished).await;

        assert_eq!(outcome.completed_pane_id, None);
        assert_eq!(first.completed_pane_id, Some(pane_id));
        assert_eq!(duplicate.completed_pane_id, None);
        let status = AgentPaneStatus {
            notification_cursor: None,
            pane_id,
            state: AgentTurnState::Completed,
            pending_question: false,
            running_since: None,
            pending_question_since: None,
            completion_key: Some("turn-1".into()),
            completion_turn_id: Some("turn-1".into()),
            completed_at: None,
            read: false,
            handled: false,
            notifications: AgentNotificationMode::All,
            background_tasks: Vec::new(),
            host_update: None,
        };
        assert_eq!(hub.agent_statuses().await, vec![status.clone()]);
        assert_eq!(
            global_messages.try_recv().unwrap(),
            ServerMessage::AgentStatus {
                status: status.clone()
            }
        );
        // The event following the outcome supplies the per-session read cursor.
        assert_eq!(
            global_messages.try_recv().unwrap(),
            ServerMessage::AgentStatus { status }
        );
        assert!(global_messages.try_recv().is_err());
    }

    #[tokio::test]
    async fn a_clear_native_title_on_the_relay_does_not_write_identity() {
        let (pool, hub, _, pane_id) = agent_pane().await;
        let mut messages = hub.subscribe();
        for message in [
            AgentDaemonMessage::NativeTitle {
                pane_id,
                title: Some("unsent native title".into()),
                named: Some(true),
            },
            AgentDaemonMessage::SessionNamed {
                pane_id,
                name: "unsent manual title".into(),
                title: "unsent native title".into(),
            },
        ] {
            hub.route_agent_from_daemon(serde_json::to_string(&message).unwrap())
                .await;
        }

        let (title, named, revision): (Option<String>, bool, i64) =
            sqlx::query_as("SELECT sealed_native_title, native_title_named, identity_revision FROM panes WHERE id = ?")
                .bind(pane_id.to_string()).fetch_one(&pool).await.unwrap();
        assert_eq!((title, named, revision), (None, false, 0));
        assert!(messages.try_recv().is_err());
    }

    #[tokio::test]
    async fn a_sealed_native_title_clears_the_manual_title_only_at_its_revision() {
        use axum::{
            Json,
            extract::{Path, State},
            http::{HeaderMap, StatusCode},
        };
        use stoa_protocol::{NativeIdentityWrite, Sealed};

        let (pool, _, host, pane) = agent_pane().await;
        sqlx::query("UPDATE daemons SET credential_hash = ? WHERE id = ?")
            .bind(crate::crypto::token_hash("fixture-credential"))
            .bind(host.to_string())
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO host_key_generations (daemon_id,generation,removal_revision,previous_active,commitment,signature,state)
                     VALUES (?,1,0,0,'fixture','fixture','active')")
            .bind(host.to_string()).execute(&pool).await.unwrap();

        let manual = "e1.1.identity.manualTitle.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        let native = "e1.1.identity.nativeTitle.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        sqlx::query("UPDATE panes SET sealed_manual_title = ?, identity_revision = 2 WHERE id = ?")
            .bind(manual)
            .bind(pane.to_string())
            .execute(&pool)
            .await
            .unwrap();

        let state = crate::AppState::new(
            pool.clone(),
            crate::tests::harness::config_at(crate::tests::harness::ORIGIN),
        );
        let mut events = state.hub.subscribe();
        let mut headers = HeaderMap::new();
        headers.insert(
            "authorization",
            "Bearer fixture-credential".parse().unwrap(),
        );
        let write = |revision| {
            crate::metadata::native(
                State(state.clone()),
                Path((host, pane)),
                headers.clone(),
                Json(NativeIdentityWrite {
                    title: Some(Sealed::try_from(native.to_owned()).unwrap()),
                    named: true,
                    clear_manual: true,
                    expected_revision: revision,
                    generation: 1,
                }),
            )
        };
        let stored = || async {
            sqlx::query_as::<_, (Option<String>, Option<String>, bool, i64)>(
                "SELECT sealed_manual_title, sealed_native_title, native_title_named, identity_revision FROM panes WHERE id = ?",
            ).bind(pane.to_string()).fetch_one(&pool).await.unwrap()
        };
        assert!(matches!(write(1).await, Err(crate::AppError::Conflict(_))));
        assert_eq!(stored().await, (Some(manual.to_owned()), None, false, 2));
        assert!(events.try_recv().is_err());
        assert_eq!(write(2).await.unwrap(), StatusCode::NO_CONTENT);
        assert_eq!(stored().await, (None, Some(native.to_owned()), true, 3));
        assert!(matches!(
            events.try_recv(),
            Ok(ServerMessage::IdentitiesChanged)
        ));
    }

    /// The provider's background work shows with the outcome, read or not. Only a status snapshot
    /// changes it, and it ends with the runtime's epoch.
    #[tokio::test]
    async fn background_work_follows_status_snapshots_until_the_runtime_restarts() {
        let (_pool, hub, _, pane_id) = agent_pane().await;
        let epoch = Uuid::now_v7();
        let message = |sequence: u64, epoch: Uuid, body: serde_json::Value| {
            let mut value = serde_json::json!({
                "paneId": pane_id, "streamEpoch": epoch, "runtimeSequence": sequence
            });
            value
                .as_object_mut()
                .unwrap()
                .extend(body.as_object().unwrap().clone());
            value.to_string()
        };
        let shell = serde_json::json!([
            {"id": "b1", "kind": "local_bash", "description": "Run the tests"}
        ]);
        for (sequence, body) in [
            (
                1,
                serde_json::json!({"type": "turnState", "turnId": "turn-1", "state": "completed"}),
            ),
            (
                2,
                serde_json::json!({
                    "type": "attention", "reason": "finished", "turnId": "turn-1", "timestamp": "a"
                }),
            ),
            (
                3,
                serde_json::json!({
                    "type": "statusSnapshot", "turnId": "turn-1", "state": "completed",
                    "backgroundTasks": shell
                }),
            ),
        ] {
            hub.route_agent_from_daemon(message(sequence, epoch, body))
                .await;
        }
        let status = hub.agent_statuses().await.remove(0);
        assert_eq!((status.read, status.background_tasks.len()), (false, 1));
        // Its answer arrived while the work goes on; another turn's event is not this wait.
        assert!(hub.waits_on_background(pane_id, "turn-1").await);
        assert!(!hub.waits_on_background(pane_id, "turn-0").await);
        // Reading the outcome keeps the work.
        hub.route_agent_from_daemon(message(
            4,
            epoch,
            serde_json::json!({"type": "attentionCleared"}),
        ))
        .await;
        let status = hub.agent_statuses().await.remove(0);
        assert_eq!((status.read, status.background_tasks.len()), (true, 1));
        assert!(hub.waits_on_background(pane_id, "turn-1").await);
        // Turn transitions keep it; the next status snapshot replaces it.
        hub.route_agent_from_daemon(message(
            5,
            epoch,
            serde_json::json!({"type": "turnState", "turnId": "turn-2", "state": "running"}),
        ))
        .await;
        assert_eq!(hub.agent_statuses().await[0].background_tasks.len(), 1);
        // The woken turn runs, so the earlier answer no longer waits; the running turn's own
        // attention can arrive before its end is reported.
        assert!(!hub.waits_on_background(pane_id, "turn-1").await);
        assert!(hub.waits_on_background(pane_id, "turn-2").await);
        hub.route_agent_from_daemon(message(
            6,
            epoch,
            serde_json::json!({"type": "statusSnapshot", "turnId": "turn-2", "state": "running"}),
        ))
        .await;
        assert!(hub.agent_statuses().await[0].background_tasks.is_empty());
        assert!(!hub.waits_on_background(pane_id, "turn-2").await);
        // A restarted runtime's work died with it.
        hub.route_agent_from_daemon(message(
            7,
            epoch,
            serde_json::json!({
                "type": "statusSnapshot", "turnId": "turn-2", "state": "running",
                "backgroundTasks": shell
            }),
        ))
        .await;
        hub.route_agent_from_daemon(message(
            0,
            Uuid::now_v7(),
            serde_json::json!({"type": "turnState", "turnId": null, "state": "idle"}),
        ))
        .await;
        assert!(hub.agent_statuses().await[0].background_tasks.is_empty());
    }

    #[tokio::test]
    async fn a_failed_or_interrupted_turn_is_handled_like_a_completion() {
        let (pool, hub, _, pane_id) = agent_pane().await;
        let epoch = Uuid::now_v7();
        let sequence = std::sync::atomic::AtomicU64::new(0);
        let send = |mut value: serde_json::Value| {
            value["paneId"] = serde_json::json!(pane_id);
            value["streamEpoch"] = serde_json::json!(epoch);
            value["runtimeSequence"] =
                serde_json::json!(sequence.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1);
            serde_json::to_string(&value).unwrap()
        };
        let turn = |id: &str, state: &str| {
            send(serde_json::json!({"type":"turnState","turnId":id,"state":state}))
        };
        let status = || async { hub.agent_statuses().await.pop().unwrap() };

        hub.route_agent_from_daemon(turn("t1", "running")).await;
        hub.route_agent_from_daemon(turn("t1", "failed")).await;
        hub.route_agent_from_daemon(send(
            serde_json::json!({"type":"attention","reason":"error","turnId":"t1","timestamp":"a"}),
        ))
        .await;
        let failed = status().await;
        assert_eq!(failed.state, AgentTurnState::Failed);
        assert_eq!(failed.completion_key.as_deref(), Some("t1"));
        assert!(!failed.read && !failed.handled);
        // Handling reads its error and keeps the mark across a Server restart.
        let handled = hub
            .handle_agent_outcome(pane_id, "t1", true, None)
            .await
            .unwrap()
            .unwrap();
        assert!(handled.read && handled.handled);
        let unread: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM agent_completion_events WHERE read_at IS NULL",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(unread, 0);
        assert!(Hub::new(pool.clone()).agent_statuses().await[0].handled);

        hub.route_agent_from_daemon(turn("t2", "running")).await;
        hub.route_agent_from_daemon(turn("t2", "interrupted")).await;
        let interrupted = status().await;
        assert_eq!(interrupted.completion_key.as_deref(), Some("t2"));
        assert!(!interrupted.handled);
        assert!(
            hub.handle_agent_outcome(pane_id, "t2", true, None)
                .await
                .unwrap()
                .unwrap()
                .handled
        );
    }

    #[tokio::test]
    async fn a_seen_completion_waits_on_the_user_until_handled_or_replaced() {
        let (pool, hub, _, pane_id) = agent_pane().await;
        let epoch = Uuid::now_v7();
        let sequence = std::sync::atomic::AtomicU64::new(0);
        let send = |mut value: serde_json::Value| {
            value["paneId"] = serde_json::json!(pane_id);
            value["streamEpoch"] = serde_json::json!(epoch);
            value["runtimeSequence"] =
                serde_json::json!(sequence.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1);
            serde_json::to_string(&value).unwrap()
        };
        let turn = |id: &str, state: &str| {
            send(serde_json::json!({"type":"turnState","turnId":id,"state":state}))
        };
        let finished = |id: &str| {
            send(
                serde_json::json!({"type":"attention","reason":"finished","turnId":id,"timestamp":id}),
            )
        };
        let tick = || tokio::time::sleep(std::time::Duration::from_millis(3));
        let status = || async { hub.agent_statuses().await.pop().unwrap() };

        hub.route_agent_from_daemon(turn("t1", "running")).await;
        hub.route_agent_from_daemon(turn("t1", "completed")).await;
        hub.route_agent_from_daemon(finished("t1")).await;
        assert!(!status().await.read && !status().await.handled);

        // Seeing it reads it, and it still waits on the user.
        tick().await;
        hub.route_agent_from_daemon(send(serde_json::json!({"type":"attentionCleared"})))
            .await;
        assert!(status().await.read && !status().await.handled);

        // Only the completion the Pane shows can be handled.
        assert_eq!(
            hub.handle_agent_outcome(pane_id, "t0", true, None)
                .await
                .unwrap(),
            None
        );
        let mut updates = hub.subscribe();
        let handled = hub
            .handle_agent_outcome(pane_id, "t1", true, None)
            .await
            .unwrap()
            .unwrap();
        assert!(handled.read && handled.handled);
        assert!(
            matches!(updates.recv().await.unwrap(), ServerMessage::AgentStatus { status } if status.handled)
        );
        // A reconnect's replay and a Server restart keep it handled.
        hub.route_agent_from_daemon(send(
            serde_json::json!({"type":"statusSnapshot","turnId":"t1","state":"completed"}),
        ))
        .await;
        assert!(status().await.handled);
        assert!(Hub::new(pool.clone()).agent_statuses().await[0].handled);

        // Taking it back leaves it read.
        let back = hub
            .handle_agent_outcome(pane_id, "t1", false, None)
            .await
            .unwrap()
            .unwrap();
        assert!(back.read && !back.handled);

        // The next turn waits on the user again, and handling it unseen reads it too.
        hub.route_agent_from_daemon(turn("t2", "running")).await;
        assert_eq!(
            hub.handle_agent_outcome(pane_id, "t1", true, None)
                .await
                .unwrap(),
            None
        );
        hub.route_agent_from_daemon(turn("t2", "completed")).await;
        hub.route_agent_from_daemon(finished("t2")).await;
        assert!(!status().await.read && !status().await.handled);
        let handled = hub
            .handle_agent_outcome(pane_id, "t2", true, None)
            .await
            .unwrap()
            .unwrap();
        assert!(handled.read && handled.handled);
        let unread: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM agent_completion_events WHERE read_at IS NULL",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(unread, 0);
        // the Host raising the same turn again after a Host restart does not bring it back.
        hub.route_agent_from_daemon(send(serde_json::json!({"type":"attention","reason":"finished","turnId":"t2","timestamp":"later"})))
            .await;
        assert!(status().await.read && status().await.handled);

        // A turn that raised no attention of its own can be handled as well.
        tick().await;
        hub.route_agent_from_daemon(turn("t3", "running")).await;
        hub.route_agent_from_daemon(turn("t3", "completed")).await;
        assert!(!status().await.read && !status().await.handled);
        let handled = hub
            .handle_agent_outcome(pane_id, "t3", true, None)
            .await
            .unwrap()
            .unwrap();
        assert!(handled.read && handled.handled);
        assert!(Hub::new(pool).agent_statuses().await[0].handled);
    }

    #[tokio::test]
    async fn pending_questions_follow_the_active_turn_and_clear_after_resolution() {
        let (_pool, hub, _, pane_id) = agent_pane().await;
        let epoch = Uuid::now_v7();
        let status = |sequence, turn, question: serde_json::Value| {
            serde_json::json!({
                "type": "statusSnapshot", "paneId": pane_id, "streamEpoch": epoch,
                "runtimeSequence": sequence, "turnId": turn, "state": "running",
                "pendingQuestion": question, "runningSince": (turn == "turn-1").then_some(42),
            })
            .to_string()
        };
        let turn_state = |sequence, turn, state| {
            serde_json::json!({
                "type": "turnState", "paneId": pane_id, "streamEpoch": epoch,
                "runtimeSequence": sequence, "turnId": turn, "state": state,
                "runningSince": (turn == "turn-2" && state == "running").then_some(300),
            })
            .to_string()
        };

        // A reconnect can restore a question without a preceding turn event.
        hub.route_agent_from_daemon(status(2, "turn-1", serde_json::json!({"since": 100})))
            .await;
        assert!(hub.agent_statuses().await[0].pending_question);
        assert_eq!(
            hub.agent_statuses().await[0].pending_question_since,
            Some(100)
        );

        assert_eq!(hub.agent_statuses().await[0].running_since, Some(42));
        hub.route_agent_from_daemon(turn_state(3, "turn-1", "running"))
            .await;
        assert_eq!(
            hub.agent_statuses().await[0].pending_question_since,
            Some(100)
        );

        let started = hub.agent_statuses().await[0].running_since.unwrap();
        hub.route_agent_from_daemon(status(4, "turn-1", serde_json::json!({"since": 200})))
            .await;
        hub.route_agent_from_daemon(status(2, "turn-1", serde_json::json!({"since": 100})))
            .await;
        assert_eq!(hub.agent_statuses().await[0].running_since, Some(started));
        assert_eq!(
            hub.agent_statuses().await[0].pending_question_since,
            Some(200)
        );

        hub.route_agent_from_daemon(status(5, "turn-1", serde_json::Value::Null))
            .await;
        assert!(!hub.agent_statuses().await[0].pending_question);
        assert_eq!(hub.agent_statuses().await[0].pending_question_since, None);

        hub.route_agent_from_daemon(status(6, "turn-1", serde_json::json!({})))
            .await;
        assert!(hub.agent_statuses().await[0].pending_question);
        hub.route_agent_from_daemon(turn_state(7, "turn-2", "running"))
            .await;
        assert!(!hub.agent_statuses().await[0].pending_question);

        assert_eq!(hub.agent_statuses().await[0].running_since, Some(300));
        hub.route_agent_from_daemon(status(8, "turn-2", serde_json::json!({})))
            .await;
        assert_eq!(hub.agent_statuses().await[0].running_since, Some(300));
        assert!(hub.agent_statuses().await[0].pending_question);
        hub.route_agent_from_daemon(turn_state(9, "turn-2", "completed"))
            .await;
        assert_eq!(hub.agent_statuses().await[0].running_since, None);
        assert!(!hub.agent_statuses().await[0].pending_question);
    }

    #[tokio::test]
    async fn completed_snapshots_restore_ui_status_without_triggering_push() {
        let (_pool, hub, _, pane_id) = agent_pane().await;
        let snapshot = AgentDaemonMessage::Snapshot {
            pane_id,
            attachment_id: Uuid::now_v7(),
            transfer_id: Uuid::now_v7(),
            chunk_index: 0,
            chunk_count: 1,
            snapshot: Box::new(stoa_protocol::AgentRuntimeSnapshot {
                provider_state: None,
                stream_epoch: Uuid::now_v7(),
                runtime_sequence: 7,
                turn_id: Some("turn-1".into()),
                state: AgentTurnState::Completed,
                items: Vec::new(),
                history_complete: true,
                metadata: Default::default(),
                message_images: Vec::new(),
            }),
        };

        // Notifications come from the Host's attention, which every installed Daemon reports.
        let outcome = hub
            .route_agent_from_daemon(serde_json::to_string(&snapshot).unwrap())
            .await;

        assert_eq!(outcome.completed_pane_id, None);
        assert_eq!(
            hub.agent_statuses().await[0].state,
            AgentTurnState::Completed
        );
    }

    #[tokio::test]
    async fn opening_a_completed_pane_does_not_clear_its_navigation_status() {
        let (_pool, hub, _, pane_id) = agent_pane().await;
        let stream_epoch = Uuid::now_v7();
        let completed = AgentDaemonMessage::TurnState {
            running_since: None,
            completed_at: None,
            pane_id,
            stream_epoch,
            runtime_sequence: 12,
            turn_id: Some("turn-1".into()),
            state: AgentTurnState::Completed,
        };
        hub.route_agent_from_daemon(serde_json::to_string(&completed).unwrap())
            .await;

        let attached_snapshot = AgentDaemonMessage::Snapshot {
            pane_id,
            attachment_id: Uuid::now_v7(),
            transfer_id: Uuid::now_v7(),
            chunk_index: 0,
            chunk_count: 1,
            snapshot: Box::new(stoa_protocol::AgentRuntimeSnapshot {
                provider_state: None,
                stream_epoch,
                runtime_sequence: 13,
                turn_id: None,
                state: AgentTurnState::Idle,
                items: Vec::new(),
                history_complete: true,
                metadata: Default::default(),
                message_images: Vec::new(),
            }),
        };

        hub.route_agent_from_daemon(serde_json::to_string(&attached_snapshot).unwrap())
            .await;

        assert_eq!(
            hub.agent_statuses().await,
            vec![AgentPaneStatus {
                notification_cursor: None,
                pane_id,
                state: AgentTurnState::Completed,
                pending_question: false,
                running_since: None,
                pending_question_since: None,
                completion_key: Some("turn-1".into()),
                completion_turn_id: Some("turn-1".into()),
                completed_at: None,
                read: false,
                handled: false,
                notifications: AgentNotificationMode::All,
                background_tasks: Vec::new(),
                host_update: None,
            }]
        );
    }

    #[tokio::test]
    async fn completion_reads_survive_replay_restart_and_do_not_read_the_next_turn() {
        let (pool, hub, _, pane_id) = agent_pane().await;
        let epoch = Uuid::now_v7();
        let send = |sequence: u64, mut value: serde_json::Value| {
            value["paneId"] = serde_json::json!(pane_id);
            value["streamEpoch"] = serde_json::json!(epoch);
            value["runtimeSequence"] = serde_json::json!(sequence);
            serde_json::to_string(&value).unwrap()
        };
        let turn = |sequence, turn: &str, state: &str| {
            send(
                sequence,
                serde_json::json!({"type":"turnState","turnId":turn,"state":state}),
            )
        };
        let finished = |sequence, turn: &str| {
            send(
                sequence,
                serde_json::json!({"type":"attention","reason":"finished","turnId":turn,"timestamp":turn}),
            )
        };
        let cleared = |sequence| send(sequence, serde_json::json!({"type":"attentionCleared"}));
        let replayed_first = send(
            5,
            serde_json::json!({"type":"statusSnapshot","turnId":"first","state":"completed"}),
        );
        hub.route_agent_from_daemon(turn(1, "first", "completed"))
            .await;
        hub.route_agent_from_daemon(finished(2, "first")).await;
        let before = hub.agent_statuses().await.pop().unwrap();
        assert!(!before.read);
        assert_eq!(before.completion_key.as_deref(), Some("first"));
        let mut updates = hub.subscribe();
        hub.route_agent_from_daemon(cleared(3)).await;
        assert!(
            matches!(updates.recv().await.unwrap(), ServerMessage::AgentStatus { status } if status.read)
        );
        hub.route_agent_from_daemon(cleared(4)).await;
        hub.route_agent_from_daemon(replayed_first.clone()).await;
        assert!(hub.agent_statuses().await[0].read);
        let restarted = Hub::new(pool.clone());
        assert!(restarted.agent_statuses().await[0].read);
        restarted
            .route_agent_from_daemon(turn(6, "first", "idle"))
            .await;
        assert!(restarted.agent_statuses().await[0].read);
        restarted
            .route_agent_from_daemon(turn(7, "second", "running"))
            .await;
        assert!(!restarted.agent_statuses().await[0].read);
        restarted
            .route_agent_from_daemon(turn(8, "second", "completed"))
            .await;
        restarted
            .route_agent_from_daemon(finished(9, "second"))
            .await;
        // A late replay of the earlier turn cannot change the current one.
        restarted.route_agent_from_daemon(replayed_first).await;
        let after = restarted.agent_statuses().await.pop().unwrap();
        assert!(!after.read);
        assert_eq!(after.completion_key.as_deref(), Some("second"));
        assert!(
            crate::notification_ledger::is_read(&pool, &pane_id.to_string(), "first")
                .await
                .unwrap()
        );
        assert!(
            !crate::notification_ledger::is_read(&pool, &pane_id.to_string(), "second")
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn provider_attention_alone_notifies_and_its_clear_reads_and_recalls() {
        let (pool, hub, _daemon_id, pane_id) = agent_pane().await;
        crate::tests::harness::add_session(&pool, "device").await;
        sqlx::query(
            "INSERT INTO client_installations(
                id, platform, shell_version, push_provider, token_hash, token_nonce, token_ciphertext,
                device_id, language
             ) VALUES ('installation', 'android', '1', 'fcm', 'hash', zeroblob(24), X'01',
                (SELECT id FROM access_devices), 'en')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let epoch = Uuid::now_v7();
        let send = |sequence: u64, mut value: serde_json::Value| {
            value["paneId"] = serde_json::json!(pane_id);
            value["streamEpoch"] = serde_json::json!(epoch);
            value["runtimeSequence"] = serde_json::json!(sequence);
            serde_json::to_string(&value).unwrap()
        };
        let events = || async {
            sqlx::query_as::<_, (String, Option<String>)>(
                "SELECT event_key, read_at FROM agent_completion_events ORDER BY created_at, event_key",
            )
            .fetch_all(&pool)
            .await
            .unwrap()
        };
        hub.route_agent_from_daemon(send(
            1,
            serde_json::json!({"type":"turnState","turnId":"t1","state":"running"}),
        ))
        .await;
        // Every permission request notifies, not only asynchronous questions.
        let asked = hub
            .route_agent_from_daemon(send(2, serde_json::json!({"type":"attention","reason":"permission","turnId":"t1","requestId":"ask","timestamp":"a","preview":"Run   tests"})))
            .await;
        assert!(asked.question_created);
        let question = crate::notification_ledger::question_key("t1", "ask");
        hub.route_agent_from_daemon(send(
            3,
            serde_json::json!({"type":"attentionResolved","requestId":"ask"}),
        ))
        .await;
        assert_eq!(events().await.len(), 1);
        assert!(
            crate::notification_ledger::is_read(&pool, &pane_id.to_string(), &question)
                .await
                .unwrap()
        );
        // The turn's outcome no longer creates a notification; the Host's attention does.
        let completed = hub
            .route_agent_from_daemon(send(
                4,
                serde_json::json!({"type":"turnState","turnId":"t1","state":"completed"}),
            ))
            .await;
        assert_eq!(completed.completed_pane_id, None);
        let finished = serde_json::json!({"type":"attention","reason":"finished","turnId":"t1","timestamp":"b","preview":"All done"});
        let first = hub.route_agent_from_daemon(send(5, finished.clone())).await;
        let replayed = hub.route_agent_from_daemon(send(6, finished)).await;
        assert_eq!(first.completed_pane_id, Some(pane_id));
        assert_eq!(replayed.completed_pane_id, None);
        assert_eq!(
            sqlx::query_scalar::<_, i64>(
                "SELECT COUNT(*) FROM agent_notification_contents WHERE event_key = 't1'"
            )
            .fetch_one(&pool)
            .await
            .unwrap(),
            0
        );
        assert_eq!(
            sqlx::query_scalar::<_, i64>(
                "SELECT COUNT(*) FROM agent_completion_deliveries WHERE event_key = 't1'"
            )
            .fetch_one(&pool)
            .await
            .unwrap(),
            1
        );
        let status = hub.agent_statuses().await.pop().unwrap();
        assert_eq!(status.completion_key.as_deref(), Some("t1"));
        assert!(!status.read);
        let mut updates = hub.subscribe();
        hub.route_agent_from_daemon(send(7, serde_json::json!({"type":"attentionCleared"})))
            .await;
        assert!(hub.agent_statuses().await[0].read);
        assert!(
            matches!(updates.recv().await.unwrap(), ServerMessage::AgentStatus { status } if status.read)
        );
        // An error without a turn still notifies once, under its own kind.
        let failed = hub
            .route_agent_from_daemon(send(
                8,
                serde_json::json!({"type":"attention","reason":"error","timestamp":"c"}),
            ))
            .await;
        assert_eq!(failed.completed_pane_id, Some(pane_id));
        let keys = events().await;
        let error = keys
            .iter()
            .find(|(key, _)| key.starts_with("error:"))
            .unwrap();
        assert_eq!(error.0, r#"error:["c"]"#);
        assert_eq!(
            crate::notification_ledger::NotificationKind::from_key(&error.0),
            crate::notification_ledger::NotificationKind::Error
        );
        assert!(error.1.is_none());
    }

    #[tokio::test]
    async fn one_provider_attention_clear_reads_turns_that_ended_while_it_was_uncleared() {
        let (pool, hub, _daemon_id, pane_id) = agent_pane().await;
        let epoch = Uuid::now_v7();
        let sequence = std::sync::atomic::AtomicU64::new(0);
        let send = |mut value: serde_json::Value| {
            value["paneId"] = serde_json::json!(pane_id);
            value["streamEpoch"] = serde_json::json!(epoch);
            value["runtimeSequence"] =
                serde_json::json!(sequence.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1);
            serde_json::to_string(&value).unwrap()
        };
        let turn = |id: &str, state: &str| {
            send(serde_json::json!({"type":"turnState","turnId":id,"state":state}))
        };
        // Server timestamps order outcomes, attentions and clears to the millisecond.
        let tick = || tokio::time::sleep(std::time::Duration::from_millis(3));
        let read = || async { hub.agent_statuses().await[0].read };

        hub.route_agent_from_daemon(turn("t5", "running")).await;
        hub.route_agent_from_daemon(turn("t5", "completed")).await;
        hub.route_agent_from_daemon(send(serde_json::json!({"type":"attention","reason":"finished","turnId":"t5","timestamp":"a"})))
            .await;
        // the Host raises no attention for turns that end while its attention is uncleared.
        for id in ["t6", "t7"] {
            hub.route_agent_from_daemon(turn(id, "running")).await;
            hub.route_agent_from_daemon(turn(id, "completed")).await;
        }
        let status = hub.agent_statuses().await.pop().unwrap();
        assert_eq!(status.completion_key.as_deref(), Some("t7"));
        assert!(!status.read);

        tick().await;
        let mut updates = hub.subscribe();
        hub.route_agent_from_daemon(send(serde_json::json!({"type":"attentionCleared"})))
            .await;
        assert!(read().await);
        assert!(
            matches!(updates.recv().await.unwrap(), ServerMessage::AgentStatus { status } if status.read)
        );
        // A reconnect replays the same outcome; it stays read, also after a Server restart.
        tick().await;
        hub.route_agent_from_daemon(send(
            serde_json::json!({"type":"statusSnapshot","turnId":"t7","state":"completed"}),
        ))
        .await;
        assert!(read().await);
        assert!(Hub::new(pool.clone()).agent_statuses().await[0].read);

        // the Host raising attention again after the clear makes the shown turn unread.
        let mut updates = hub.subscribe();
        hub.route_agent_from_daemon(send(serde_json::json!({"type":"attention","reason":"finished","turnId":"t7","timestamp":"b"})))
            .await;
        assert!(!read().await);
        assert!(
            matches!(updates.recv().await.unwrap(), ServerMessage::AgentStatus { status } if !status.read)
        );
        tick().await;
        hub.route_agent_from_daemon(send(serde_json::json!({"type":"attentionCleared"})))
            .await;
        assert!(read().await);

        // A turn ending after the clear is unread before its attention arrives.
        tick().await;
        hub.route_agent_from_daemon(turn("t8", "running")).await;
        hub.route_agent_from_daemon(turn("t8", "completed")).await;
        assert!(!read().await);
        assert!(!Hub::new(pool).agent_statuses().await[0].read);
    }

    #[tokio::test]
    async fn completed_agent_outcome_survives_server_restart_until_new_work() {
        let (pool, hub, _daemon_id, pane_id) = agent_pane().await;
        crate::tests::harness::add_session(&pool, "device").await;
        sqlx::query(
            "INSERT INTO client_installations(
                id, platform, shell_version, push_provider, token_hash, token_nonce, token_ciphertext,
                device_id, language
             ) VALUES ('installation', 'android', '1', 'fcm', 'hash', zeroblob(24), X'01',
                (SELECT id FROM access_devices), 'en')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let epoch = Uuid::now_v7();
        let completed_at = Some(1_796_119_217_123);
        let completed = AgentDaemonMessage::TurnState {
            running_since: None,
            completed_at,
            pane_id,
            stream_epoch: epoch,
            runtime_sequence: 12,
            turn_id: Some("turn-1".into()),
            state: AgentTurnState::Completed,
        };
        let finished = serde_json::json!({
            "type": "attention", "paneId": pane_id, "streamEpoch": epoch,
            "runtimeSequence": 13, "reason": "finished", "turnId": "turn-1", "timestamp": "a"
        })
        .to_string();
        hub.route_agent_from_daemon(serde_json::to_string(&completed).unwrap())
            .await;
        hub.route_agent_from_daemon(finished.clone()).await;
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM agent_completion_deliveries")
                .fetch_one(&pool)
                .await
                .unwrap(),
            1
        );

        let restarted = Hub::new(pool.clone());
        let restored = &restarted.agent_statuses().await[0];
        assert_eq!(restored.state, AgentTurnState::Completed);
        assert_eq!(restored.completed_at, completed_at);
        // The Daemon replays the outcome and attention after reconnecting, even if it lost
        // the source timestamp. The Server keeps the time it already knows for this turn.
        restarted
            .route_agent_from_daemon(
                serde_json::json!({
                    "type": "statusSnapshot", "paneId": pane_id, "streamEpoch": epoch,
                    "runtimeSequence": 14, "turnId": "turn-1", "state": "completed",
                })
                .to_string(),
            )
            .await;
        assert_eq!(
            restarted.agent_statuses().await[0].completed_at,
            completed_at
        );
        restarted.route_agent_from_daemon(finished).await;
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM agent_completion_deliveries")
                .fetch_one(&pool)
                .await
                .unwrap(),
            1
        );
        let idle = AgentDaemonMessage::StatusSnapshot {
            running_since: None,
            completed_at: None,
            pending_question: None,
            pane_id,
            stream_epoch: Uuid::now_v7(),
            runtime_sequence: 0,
            turn_id: None,
            state: AgentTurnState::Idle,
            background_tasks: Vec::new(),
            host_update: None,
        };
        restarted
            .route_agent_from_daemon(serde_json::to_string(&idle).unwrap())
            .await;
        assert_eq!(
            restarted.agent_statuses().await[0].state,
            AgentTurnState::Completed
        );

        let running = AgentDaemonMessage::TurnState {
            running_since: None,
            completed_at: None,
            pane_id,
            stream_epoch: Uuid::now_v7(),
            runtime_sequence: 1,
            turn_id: Some("turn-2".into()),
            state: AgentTurnState::Running,
        };
        restarted
            .route_agent_from_daemon(serde_json::to_string(&running).unwrap())
            .await;
        assert_eq!(
            restarted.agent_statuses().await[0].state,
            AgentTurnState::Running
        );
        assert_eq!(restarted.agent_statuses().await[0].completed_at, None);
    }

    #[tokio::test]
    async fn recovering_keeps_the_read_outcome_and_a_missed_completion_is_unread() {
        let (pool, hub, _, pane) = agent_pane().await;
        crate::tests::harness::add_session(&pool, "device").await;
        let bundle: String = sqlx::query_scalar("SELECT bundle_id FROM access_devices")
            .fetch_one(&pool)
            .await
            .unwrap();
        let epoch = Uuid::now_v7();
        let restarted = Uuid::now_v7();
        let status = |epoch, sequence, turn, state| {
            serde_json::json!({
                "type":"statusSnapshot", "paneId":pane, "streamEpoch":epoch,
                "runtimeSequence":sequence,"turnId":turn,"state":state
            })
            .to_string()
        };
        let first = status(epoch, 1, "seen", "completed");
        hub.route_agent_from_daemon(first).await;
        let mut tx = pool.begin().await.unwrap();
        assert!(
            crate::notification_ledger::acknowledge(
                &mut tx,
                pane,
                bundle.parse().unwrap(),
                i64::MAX,
            )
            .await
            .unwrap()
        );
        tx.commit().await.unwrap();
        let outcome_time = || async {
            sqlx::query_scalar::<_, String>(
                "SELECT updated_at FROM agent_outcomes WHERE pane_id = ?",
            )
            .bind(pane.to_string())
            .fetch_one(&pool)
            .await
            .unwrap()
        };
        let receipt = |turn: &'static str| {
            let bundle = &bundle;
            let pool = &pool;
            async move {
                sqlx::query_scalar::<_, Option<String>>(
                    "SELECT read_at FROM notification_receipts WHERE pane_id=? AND event_key=? AND bundle_id=? AND outcome",
                )
                .bind(pane.to_string())
                .bind(turn)
                .bind(bundle)
                .fetch_one(pool)
                .await
                .unwrap()
            }
        };
        let original_time = outcome_time().await;
        let original_receipt = receipt("seen").await;
        assert!(original_receipt.is_some());

        hub.route_agent_from_daemon(status(restarted, 1, "", "recovering"))
            .await;
        let shown = hub.agent_statuses().await.pop().unwrap();
        assert_eq!(shown.state, AgentTurnState::Completed);
        assert_eq!(shown.completion_key.as_deref(), Some("seen"));
        assert_eq!(hub.active_agent_panes().await, vec![pane]);
        assert_eq!(outcome_time().await, original_time);
        assert_eq!(receipt("seen").await, original_receipt);

        hub.route_agent_from_daemon(status(restarted, 2, "seen", "completed"))
            .await;
        assert_eq!(outcome_time().await, original_time);
        assert_eq!(receipt("seen").await, original_receipt);

        hub.route_agent_from_daemon(status(restarted, 3, "", "recovering"))
            .await;
        hub.route_agent_from_daemon(status(restarted, 4, "missed", "completed"))
            .await;
        let shown = hub.agent_statuses().await.pop().unwrap();
        assert_eq!(shown.completion_key.as_deref(), Some("missed"));
        assert!(!shown.read && !shown.handled);
        assert_eq!(receipt("missed").await, None);
    }

    #[tokio::test]
    async fn recovered_completion_enqueues_push_once_after_server_downtime() {
        let (pool, hub, _daemon_id, pane_id) = agent_pane().await;
        crate::tests::harness::add_session(&pool, "device").await;
        sqlx::query(
            "INSERT INTO client_installations(
                id, platform, shell_version, push_provider, token_hash, token_nonce, token_ciphertext,
                device_id, language
             ) VALUES ('installation', 'android', '1', 'fcm', 'hash', zeroblob(24), X'01',
                (SELECT id FROM access_devices), 'en')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let epoch = Uuid::now_v7();
        let recovered = AgentDaemonMessage::StatusSnapshot {
            running_since: None,
            completed_at: None,
            pending_question: None,
            pane_id,
            stream_epoch: epoch,
            runtime_sequence: 7,
            turn_id: Some("turn-offline".into()),
            state: AgentTurnState::Completed,
            background_tasks: Vec::new(),
            host_update: None,
        };
        // The turn ended while the Server was down; the Daemon replays its outcome and the
        // attention that is still uncleared.
        let attention = serde_json::json!({
            "type": "attention", "paneId": pane_id, "streamEpoch": epoch,
            "runtimeSequence": 7, "reason": "finished", "turnId": "turn-offline",
            "timestamp": "offline"
        })
        .to_string();
        let text = serde_json::to_string(&recovered).unwrap();
        assert_eq!(
            hub.route_agent_from_daemon(text.clone())
                .await
                .completed_pane_id,
            None
        );
        assert_eq!(
            hub.route_agent_from_daemon(attention.clone())
                .await
                .completed_pane_id,
            Some(pane_id)
        );
        hub.route_agent_from_daemon(text).await;
        assert_eq!(
            hub.route_agent_from_daemon(attention)
                .await
                .completed_pane_id,
            None
        );
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM agent_completion_deliveries")
                .fetch_one(&pool)
                .await
                .unwrap(),
            1
        );
    }

    #[tokio::test]
    async fn host_update_broadcasts_on_change_and_survives_outcome_updates() {
        let (_pool, hub, _daemon_id, pane_id) = agent_pane().await;
        let mut messages = hub.subscribe();
        let epoch = Uuid::now_v7();
        let outdated = stoa_protocol::AgentPaneHostUpdate {
            generation: 98,
            target_generation: 99,
            compatible: true,
            can_move: false,
            resumable: true,
        };
        let first = AgentDaemonMessage::StatusSnapshot {
            running_since: None,
            completed_at: None,
            pending_question: None,
            pane_id,
            stream_epoch: epoch,
            runtime_sequence: 1,
            turn_id: Some("turn-1".into()),
            state: AgentTurnState::Completed,
            background_tasks: Vec::new(),
            host_update: Some(outdated.clone()),
        };
        hub.route_agent_from_daemon(serde_json::to_string(&first).unwrap())
            .await;
        let status = hub.agent_statuses().await;
        assert_eq!(status[0].host_update, Some(outdated.clone()));
        assert!(matches!(
            messages.try_recv(),
            Ok(ServerMessage::AgentStatus { status }) if status.host_update == Some(outdated.clone())
        ));
        // Handling the outcome preserves the Pane's outdated Host status.
        let handled = hub
            .handle_agent_outcome(pane_id, "turn-1", true, None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(handled.host_update, Some(outdated.clone()));
        let _ = messages.try_recv();

        // Flipping `can_move` to true broadcasts an updated status.
        let movable = stoa_protocol::AgentPaneHostUpdate {
            can_move: true,
            ..outdated
        };
        let second = AgentDaemonMessage::StatusSnapshot {
            running_since: None,
            completed_at: None,
            pending_question: None,
            pane_id,
            stream_epoch: epoch,
            runtime_sequence: 2,
            turn_id: Some("turn-1".into()),
            state: AgentTurnState::Completed,
            background_tasks: Vec::new(),
            host_update: Some(movable.clone()),
        };
        hub.route_agent_from_daemon(serde_json::to_string(&second).unwrap())
            .await;
        assert!(matches!(
            messages.try_recv(),
            Ok(ServerMessage::AgentStatus { status }) if status.host_update == Some(movable.clone())
        ));

        // Moving onto the current Host clears `host_update` in a new stream epoch.
        let cleared = AgentDaemonMessage::StatusSnapshot {
            running_since: None,
            completed_at: None,
            pending_question: None,
            pane_id,
            stream_epoch: Uuid::now_v7(),
            runtime_sequence: 1,
            turn_id: Some("turn-1".into()),
            state: AgentTurnState::Idle,
            background_tasks: Vec::new(),
            host_update: None,
        };
        hub.route_agent_from_daemon(serde_json::to_string(&cleared).unwrap())
            .await;
        assert_eq!(hub.agent_statuses().await[0].host_update, None);
        assert!(matches!(
            messages.try_recv(),
            Ok(ServerMessage::AgentStatus { status }) if status.host_update.is_none()
        ));
    }

    #[tokio::test]
    async fn questions_only_mode_suppresses_non_question_deliveries_and_persists_when_idle() {
        let (pool, hub, daemon_id, pane_id) = agent_pane().await;
        let bundle = Uuid::now_v7();
        let desktop_device = Uuid::now_v7();
        let phone_device = Uuid::now_v7();
        sqlx::query("INSERT INTO access_bundles(id) VALUES (?)")
            .bind(bundle.to_string())
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO access_grants(bundle_id, daemon_id) VALUES (?, ?)")
            .bind(bundle.to_string())
            .bind(daemon_id.to_string())
            .execute(&pool)
            .await
            .unwrap();
        for (device, name) in [(desktop_device, "Mac"), (phone_device, "Pixel")] {
            sqlx::query(
                "INSERT INTO access_devices(id, bundle_id, name, kind, token_hash, encryption_key)
                 VALUES (?, ?, ?, 'device', ?, 'key')",
            )
            .bind(device.to_string())
            .bind(bundle.to_string())
            .bind(name)
            .bind(format!("hash-{device}"))
            .execute(&pool)
            .await
            .unwrap();
        }
        sqlx::query(
            "INSERT INTO client_installations(id, platform, shell_version, push_provider, token_hash, token_nonce, token_ciphertext, device_id, language)
             VALUES ('phone-1', 'android', '0.2.29', 'fcm', 'hash-phone-1', zeroblob(24), X'01', ?, 'en')",
        )
        .bind(phone_device.to_string())
        .execute(&pool)
        .await
        .unwrap();

        let mut messages = hub.subscribe();
        let updated = hub
            .set_pane_notifications(pane_id, AgentNotificationMode::Questions)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(updated.state, AgentTurnState::Idle);
        assert_eq!(updated.notifications, AgentNotificationMode::Questions);
        assert!(matches!(
            messages.try_recv(),
            Ok(ServerMessage::AgentStatus { status })
                if status.pane_id == pane_id
                    && status.notifications == AgentNotificationMode::Questions
        ));

        // Even after a Server restart while idle, `agent_statuses()` keeps the non-default mode.
        let restarted = Hub::new(pool.clone());
        assert_eq!(
            restarted.agent_statuses().await,
            vec![idle_notification_status(
                pane_id,
                AgentNotificationMode::Questions
            )]
        );

        let epoch = Uuid::now_v7();
        let mut seq = 0u64;
        let mut send = |mut value: serde_json::Value| {
            seq += 1;
            value["paneId"] = serde_json::json!(pane_id);
            value["streamEpoch"] = serde_json::json!(epoch);
            value["runtimeSequence"] = serde_json::json!(seq);
            serde_json::to_string(&value).unwrap()
        };

        // Turn 1: finished, out-of-turn response, and error stay out of Push and Desktop delivery,
        // while permission requests still deliver to both.
        hub.route_agent_from_daemon(send(serde_json::json!({
            "type": "turnState", "turnId": "t1", "state": "running"
        })))
        .await;
        assert!(
            hub.route_agent_from_daemon(send(serde_json::json!({
                "type": "attention", "reason": "permission", "turnId": "t1",
                "requestId": "req-1", "timestamp": "a"
            })))
            .await
            .question_created
        );
        hub.route_agent_from_daemon(send(serde_json::json!({
            "type": "turnState", "turnId": "t1", "state": "completed"
        })))
        .await;
        assert_eq!(
            hub.route_agent_from_daemon(send(serde_json::json!({
                "type": "attention", "reason": "finished", "turnId": "t1", "timestamp": "b"
            })))
            .await
            .completed_pane_id,
            Some(pane_id)
        );
        assert_eq!(
            hub.route_agent_from_daemon(send(serde_json::json!({
                "type": "attention", "reason": "response", "requestId": "resp-1", "timestamp": "c"
            })))
            .await
            .completed_pane_id,
            Some(pane_id)
        );
        assert_eq!(
            hub.route_agent_from_daemon(send(serde_json::json!({
                "type": "attention", "reason": "error", "turnId": "t1", "timestamp": "d"
            })))
            .await
            .completed_pane_id,
            Some(pane_id)
        );

        let push_keys: Vec<String> = sqlx::query_scalar(
            "SELECT event_key FROM agent_completion_deliveries WHERE pane_id = ? ORDER BY event_key",
        )
        .bind(pane_id.to_string())
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(push_keys, vec![r#"question:["t1","req-1"]"#]);

        let desktop_keys: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT event_key FROM notification_targets WHERE pane_id = ? AND desktop = 1 ORDER BY event_key",
        )
        .bind(pane_id.to_string())
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(desktop_keys, vec![r#"question:["t1","req-1"]"#]);

        // UI unread state and status mode remain intact even when delivery is suppressed.
        let statuses = hub.agent_statuses().await;
        assert_eq!(statuses.len(), 1);
        assert_eq!(statuses[0].state, AgentTurnState::Completed);
        assert!(!statuses[0].read);
        assert_eq!(statuses[0].notifications, AgentNotificationMode::Questions);

        // Switching back to `all` does not retroactively enqueue old turns, and delivers new ones.
        hub.set_pane_notifications(pane_id, AgentNotificationMode::All)
            .await
            .unwrap();
        hub.route_agent_from_daemon(send(serde_json::json!({
            "type": "turnState", "turnId": "t2", "state": "completed"
        })))
        .await;
        hub.route_agent_from_daemon(send(serde_json::json!({
            "type": "attention", "reason": "finished", "turnId": "t2", "timestamp": "e"
        })))
        .await;
        let push_keys: Vec<String> = sqlx::query_scalar(
            "SELECT event_key FROM agent_completion_deliveries WHERE pane_id = ? ORDER BY event_key",
        )
        .bind(pane_id.to_string())
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(push_keys, vec![r#"question:["t1","req-1"]"#, "t2"]);
    }
}
