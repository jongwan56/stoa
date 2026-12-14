//! Provider-neutral state the Agent Host needs to replay a live Pane.
use super::subagents::Subagents;
use super::timeline::{ForkTarget, PageQuery, Timeline};
use crate::error::{DaemonError, DaemonResult};
use serde_json::{Value, json};
use stoa_domain::PaneId;
use stoa_protocol::AgentBackgroundTask;

pub(super) struct HistoryRow {
    pub item: Value,
    pub turn: Option<String>,
    pub message: Option<String>,
    pub time: Option<String>,
}

#[derive(Default)]
enum ReplayClock {
    #[default]
    Live,
    Recorded(String),
}

pub(super) struct LiveState {
    pane: PaneId,
    provider: String,
    native_id: String,
    cwd: String,
    persistent: bool,
    title: Option<String>,
    native_title: Option<String>,
    /// Whether a person set `native_title`, when the agent's record tells.
    native_title_named: Option<bool>,
    mode: Option<String>,
    model: Option<String>,
    thinking: Option<String>,
    options: Value,
    modes: Vec<Value>,
    controls: Vec<Value>,
    timeline: Timeline,
    sequence: u64,
    active: Vec<(String, Option<String>)>,
    last_turn: Option<String>,
    last_outcome: Option<Value>,
    last_text: Option<String>,
    completed_turns: u64,
    // Preserve arrival order in snapshots, including a Pane's first attach.
    pending: Vec<(String, Value)>,
    attention: Option<Value>,
    capabilities: Value,
    workspace_features: Value,
    catalog_profile: super::catalog::ModelProfile,
    usage: Option<Value>,
    usage_warning: Value,
    warnings: Vec<Value>,
    turn_status: Value,
    turn_retry: Value,
    opened: String,
    updated: String,
    last_user_message: Option<String>,
    rewind_pending: bool,
    background: Vec<AgentBackgroundTask>,
    children: Subagents,
    replay_clock: ReplayClock,
}

impl LiveState {
    pub(super) fn new(
        pane: PaneId,
        provider: &str,
        native_id: String,
        cwd: String,
        settings: &Value,
        capabilities: Value,
        workspace_features: Value,
    ) -> Self {
        let now = timestamp();
        Self {
            pane,
            provider: provider.into(),
            native_id,
            cwd,
            persistent: false,
            title: None,
            native_title: None,
            native_title_named: None,
            mode: settings["modeId"].as_str().map(str::to_owned),
            model: settings["model"].as_str().map(str::to_owned),
            thinking: settings["thinkingOptionId"].as_str().map(str::to_owned),
            options: settings
                .get("providerOptions")
                .cloned()
                .unwrap_or_else(|| json!({})),
            modes: Vec::new(),
            controls: Vec::new(),
            timeline: Timeline::default(),
            sequence: 0,
            active: Vec::new(),
            last_turn: None,
            last_outcome: None,
            last_text: None,
            completed_turns: 0,
            pending: Vec::new(),
            attention: None,
            capabilities,
            workspace_features,
            catalog_profile: super::catalog::ModelProfile::read(settings),
            usage: None,
            usage_warning: Value::Null,
            warnings: Vec::new(),
            turn_status: Value::Null,
            turn_retry: Value::Null,
            opened: now.clone(),
            updated: now,
            last_user_message: None,
            rewind_pending: false,
            background: Vec::new(),
            children: Subagents::default(),
            replay_clock: ReplayClock::Live,
        }
    }

    /// Sets the clock used while replaying recorded Host frames to when the Host recorded one.
    pub(super) fn set_replay_time(&mut self, time: String) {
        self.replay_clock = ReplayClock::Recorded(time);
    }

    /// Returns to live wall-clock timestamps after Thin Host catch-up replay completes.
    pub(super) fn end_replay(&mut self) {
        self.replay_clock = ReplayClock::Live;
    }

    fn event_time(&self) -> Option<String> {
        Some(self.wall_time())
    }

    fn wall_time(&self) -> String {
        match &self.replay_clock {
            ReplayClock::Recorded(stamp) => stamp.clone(),
            ReplayClock::Live => timestamp(),
        }
    }

    pub(super) fn native_id(&self) -> &str {
        &self.native_id
    }

    pub(super) fn completed_turns(&self) -> u64 {
        self.completed_turns
    }

    pub(super) fn set_completed_turns(&mut self, turns: u64) {
        self.completed_turns = turns;
    }

    /// The agent goes on with the same conversation under another native session.
    pub(super) fn switch_native_id(&mut self, id: String) {
        self.native_id = id;
        self.persistent = true;
    }

    pub(super) fn provider(&self) -> &str {
        &self.provider
    }

    pub(super) fn message_turn(&self, message: &str) -> Option<Result<&str, ()>> {
        self.timeline.message_turn(message)
    }

    pub(super) fn provider_prompt_id<'a>(&'a self, message: &'a str) -> &'a str {
        self.timeline.provider_prompt_id(message)
    }

    pub(super) fn identify_prompt(&mut self, turn: &str, provider_message: &str) -> Option<Value> {
        let client = self.timeline.bind_provider_prompt(turn, provider_message)?;
        let mut event = self.state_event();
        event["messageIdentity"] =
            json!({"clientMessageId":client,"providerMessageId":provider_message});
        Some(event)
    }

    pub(super) fn fork_boundary(&self, args: &Value) -> Result<Option<String>, ()> {
        self.timeline.fork_boundary(args)
    }

    pub(super) fn fork_target(&self, args: &Value) -> Result<Option<ForkTarget>, ()> {
        self.timeline.fork_target(args)
    }

    pub(super) fn set_workspace_features(&mut self, workspace_features: Value) -> bool {
        if self.workspace_features == workspace_features {
            return false;
        }
        self.workspace_features = workspace_features;
        true
    }

    pub(super) fn workspace_features(&self) -> &Value {
        &self.workspace_features
    }

    pub(super) fn prompt_after(&self, args: &Value) -> Result<Option<String>, ()> {
        self.timeline.prompt_after(args)
    }

    pub(super) fn replace_history(
        &mut self,
        thread: String,
        title: Option<String>,
        rows: Vec<HistoryRow>,
        persistent: bool,
    ) -> Value {
        self.native_id = thread;
        self.put_native_title(title);
        self.persistent = persistent;
        self.last_turn = None;
        self.last_outcome = None;
        self.last_text = None;
        self.last_user_message = None;
        self.attention = None;
        self.turn_status = Value::Null;
        self.turn_retry = Value::Null;
        self.fill_history(rows);
        let mut timeline = self.page(&PageQuery::snapshot());
        timeline["reset"] = json!(true);
        self.envelope(
            json!({"type":"timeline_replacement","timeline":timeline,"subagents":self.children.list()}),
            None,
            None,
            false,
        )
    }

    pub(super) fn cwd(&self) -> &str {
        &self.cwd
    }

    pub(super) fn update_settings(&mut self, settings: &Value) {
        self.mode = settings["modeId"].as_str().map(str::to_owned);
        self.model = settings["model"].as_str().map(str::to_owned);
        self.thinking = settings["thinkingOptionId"].as_str().map(str::to_owned);
        if let Some(options) = settings.get("providerOptions") {
            self.options = options.clone();
        }
    }

    pub(super) fn settings(&self) -> Value {
        json!({"modeId":self.mode,"model":self.model,"thinkingOptionId":self.thinking,"providerOptions":self.options})
    }

    pub(super) fn catalog(&mut self, modes: Vec<Value>, controls: Vec<Value>) {
        self.modes = modes;
        self.controls = controls;
    }

    pub(super) fn catalog_payload(&self, models: Vec<Value>, images: &[&str]) -> Value {
        let mut payload = json!({
            "models":self.catalog_profile.display(&self.provider,models),"modes":self.modes,"defaultModeId":self.mode,
            "controls":self.controls,"options":self.options,"imageMimeTypes":images,
        });
        if let Some(saves) = self
            .capabilities
            .get("supportsNativeSettings")
            .and_then(Value::as_bool)
        {
            payload["supportsNativeSettings"] = json!(saves);
        }
        payload
    }

    pub(super) fn persistent(&self) -> bool {
        self.persistent
    }

    pub(super) fn put_catalog_profile(&mut self, profile: super::catalog::ModelProfile) {
        self.catalog_profile = profile;
    }

    pub(super) fn put_title(&mut self, title: Option<String>) {
        self.title = title.filter(|text| !text.is_empty());
    }

    pub(super) fn title(&self) -> Option<&str> {
        self.title.as_deref()
    }

    pub(super) fn put_native_title(&mut self, title: Option<String>) {
        self.native_title = title.filter(|text| !text.is_empty());
    }

    pub(super) fn native_title(&self) -> Option<&str> {
        self.native_title.as_deref()
    }

    /// Says whether a person set the native title (a rename) or the agent made it up, for an
    /// agent whose record tells.
    pub(super) fn put_native_title_named(&mut self, named: Option<bool>) {
        self.native_title_named = named;
    }

    pub(super) fn mark_persistent(&mut self) {
        self.persistent = true;
    }

    pub(super) fn set_rewind_pending(&mut self, pending: bool) {
        self.rewind_pending = pending;
    }

    pub(super) fn rewind_pending(&self) -> bool {
        self.rewind_pending
    }

    pub(super) fn turn_id(&self) -> Option<&str> {
        self.active.last().map(|(id, _)| id.as_str())
    }

    pub(super) fn latest_turn_id(&self) -> Option<&str> {
        self.turn_id().or(self.last_turn.as_deref())
    }

    pub(super) fn knows_turn(&self, turn: &str) -> bool {
        self.active.iter().any(|(id, _)| id == turn) || self.last_turn.as_deref() == Some(turn)
    }

    fn active_turns(&self) -> Vec<&str> {
        self.active.iter().map(|(id, _)| id.as_str()).collect()
    }

    pub(super) fn activity(&self, process_running: bool) -> Value {
        let subagents = self
            .background
            .iter()
            .filter(|task| task.kind == "local_agent")
            .count();
        json!({
            "running": !self.active.is_empty(), "pendingPermissions": self.pending.len(),
            "runningSubagents": subagents.max(self.children.running()), "processRunning": process_running,
        })
    }

    pub(super) fn can_release(&self) -> bool {
        self.persistent && self.can_restart()
    }

    pub(super) fn can_restart(&self) -> bool {
        self.active.is_empty()
            && self.pending.is_empty()
            && self.background.is_empty()
            && self.children.running() == 0
            && !self.rewind_pending
    }

    pub(super) fn background_changed(&mut self, tasks: Vec<AgentBackgroundTask>) -> Option<Value> {
        if self.background == tasks {
            return None;
        }
        self.background = tasks;
        Some(self.state_event())
    }

    pub(super) fn has_background(&self) -> bool {
        !self.background.is_empty()
    }

    pub(super) fn page(&self, query: &PageQuery) -> Value {
        self.timeline.page(query)
    }

    pub(super) async fn search(&self, args: &Value) -> DaemonResult<Value> {
        let query = args[0].as_str().unwrap_or_default();
        let cursor = args[1].as_u64().unwrap_or_default();
        let mut result = if let Some(child) = args[2].as_str() {
            self.children
                .search(child, query, cursor)
                .await?
                .ok_or_else(unknown_child)?
        } else {
            self.timeline.search(query, cursor).await?
        };
        result["agentId"] = json!(self.pane);
        Ok(result)
    }

    pub(super) fn subagent_history(&self, args: &Value) -> DaemonResult<Value> {
        let id = args[0].as_str().ok_or_else(unknown_child)?;
        let query = if args[1].is_null() {
            PageQuery::default()
        } else {
            serde_json::from_value(args[1].clone())?
        };
        self.children.page(id, &query).ok_or_else(unknown_child)
    }

    pub(super) fn knows_child(&self, id: &str) -> bool {
        self.children.contains(id)
    }

    pub(super) fn child_needs_history(&self, id: &str) -> bool {
        self.children.needs_history(id)
    }

    pub(super) fn recover_child(&mut self, id: &str, rows: Vec<HistoryRow>) {
        if self.children.needs_history(id) {
            self.children.fill(id, rows);
        }
    }

    pub(super) fn upsert_child(&mut self, id: &str, patch: Value) -> Value {
        let now = self.wall_time();
        let update = self
            .children
            .upsert(self.pane, &self.provider, id, &patch, &now);
        self.child_event(update)
    }

    pub(super) fn restore_child(&mut self, id: &str, metadata: &Value, rows: Vec<HistoryRow>) {
        self.remember_child(id, metadata);
        self.children.fill(id, rows);
    }

    pub(super) fn remember_child(&mut self, id: &str, metadata: &Value) {
        self.children
            .upsert(self.pane, &self.provider, id, metadata, &self.opened);
    }

    pub(super) fn clear_children(&mut self) -> Vec<String> {
        std::mem::take(&mut self.children).ids()
    }

    pub(super) fn remove_obsolete_children(&mut self, previous: Vec<String>) -> Vec<Value> {
        previous
            .into_iter()
            .filter_map(|id| {
                (!self.children.contains(&id)).then(|| {
                    self.child_event(json!({
                "type":"remove","parentAgentId":self.pane,"subagentId":id,"provider":self.provider,
            }))
                })
            })
            .collect()
    }

    /// Adds a row to a child's conversation at the time its provider recorded it.
    pub(super) fn record_child(&mut self, id: &str, row: HistoryRow) -> Option<Value> {
        let update = self.children.append(self.pane, &self.provider, id, row)?;
        Some(self.child_event(update))
    }

    pub(super) fn append_child(
        &mut self,
        id: &str,
        item: Value,
        turn: Option<&str>,
    ) -> Option<Value> {
        self.record_child(
            id,
            HistoryRow {
                item,
                turn: turn.map(str::to_owned),
                message: None,
                time: self.event_time(),
            },
        )
    }

    fn child_event(&mut self, update: Value) -> Value {
        let mut envelope = self.state_event();
        envelope["subagent"] = update;
        envelope
    }

    pub(super) fn fill_history(&mut self, items: impl IntoIterator<Item = HistoryRow>) {
        self.timeline = Timeline::default();
        let mut time: Option<String> = None;
        for row in items {
            if let Some(stamp) = &row.time {
                time = Some(stamp.clone());
            }
            if row.item["type"] == "user_message"
                && let Some(stamp) = &time
            {
                self.last_user_message = Some(stamp.clone());
            }
            let stamp = if row.item["type"] == "turn_outcome" {
                row.time
            } else {
                time.clone()
            };
            self.timeline
                .append(row.item, stamp, row.turn.as_deref(), row.message.as_deref());
        }
    }

    fn runtime(&self) -> Value {
        json!({
            "provider":self.provider,"sessionId":self.native_id,
            "modeId":self.mode,"model":self.model,"thinkingOptionId":self.thinking,
        })
    }

    fn persistence(&self) -> Value {
        if self.persistent {
            json!({"provider":self.provider,"sessionId":self.native_id})
        } else {
            Value::Null
        }
    }

    fn lifecycle(&self) -> &'static str {
        if !self.active.is_empty() {
            "running"
        } else if self
            .last_outcome
            .as_ref()
            .is_some_and(|event| event["type"] == "turn_failed")
        {
            "error"
        } else {
            "idle"
        }
    }

    fn permissions(&self) -> Vec<&Value> {
        self.pending.iter().map(|(_, request)| request).collect()
    }

    fn agent(&self) -> Value {
        let attention = self.attention.as_ref();
        let mut active = self
            .active
            .last()
            .map(|(turn, started)| json!({"turnId":turn,"startedAt":started}));
        if let Some(turn) = active.as_mut() {
            if !self.turn_status.is_null() {
                turn["status"] = self.turn_status.clone();
            }
            if !self.turn_retry.is_null() {
                turn["retry"] = self.turn_retry.clone();
            }
        }
        let mut snapshot = json!({
            "provider": self.provider, "id":self.pane, "workspaceId":self.pane,
            "title":self.title,"nativeTitle":self.native_title,"cwd":self.cwd,
            "createdAt":self.opened,"updatedAt":self.updated,"lastUserMessageAt":self.last_user_message,
            "status":self.lifecycle(),"activeTurn":active,
            "capabilities":self.capabilities,"features":[],"controls":self.controls,"availableModes":self.modes,
            "model":self.model,"thinkingOptionId":self.thinking,"currentModeId":self.mode,
            "persistence":self.persistence(),"runtimeInfo":self.runtime(),
            "pendingPermissions":self.permissions(),"requiresAttention":attention.is_some(),
            "attentionReason":attention.and_then(|attention| attention.get("reason")),
            "attentionTimestamp":attention.and_then(|attention| attention.get("timestamp")),
            "metadata":{},"options":self.options,"labels":{},"rewindPending":self.rewind_pending,
        });
        if let Some(named) = self.native_title_named {
            snapshot["nativeTitleNamed"] = json!(named);
        }
        if let Some(usage) = &self.usage {
            snapshot["lastUsage"] = usage.clone();
        }
        if !self.usage_warning.is_null() {
            snapshot["usageWarning"] = self.usage_warning.clone();
        }
        if !self.warnings.is_empty() {
            snapshot["warnings"] = json!(self.warnings);
            snapshot["mcpStartupWarnings"] = json!(
                self.warnings
                    .iter()
                    .filter(|warning| warning["source"] == "mcpServer")
                    .map(|warning| json!({"server":warning["server"],"reports":warning["reports"]}))
                    .collect::<Vec<_>>()
            );
        }
        if !self.background.is_empty() {
            snapshot["backgroundWork"] = json!({"count": self.background.len()});
        }
        snapshot
    }

    pub(super) fn snapshot(&self) -> Value {
        json!({
            "agent":self.agent(),"provider":self.provider,"sessionId":self.native_id,
            "sequence":self.sequence,"timeline":self.page(&PageQuery::snapshot()),
            "lifecycle":self.lifecycle(),"capabilities":self.capabilities,
            "workspaceFeatures":self.workspace_features,"runtime":self.runtime(),
            "activeTurns":self.active_turns(),"pendingPermissions":self.permissions(),
            "subagents":self.children.list(),"backgroundTasks":self.background,"availableModes":self.modes,"features":[],
            "turnId":self.latest_turn_id(),
            "lastOutcome":self.last_outcome,"completionText":self.last_text,
            "completedTurns":self.completed_turns,
            "usage":self.usage,"persistence":self.persistence(),
        })
    }

    pub(super) fn state_event(&mut self) -> Value {
        self.envelope(
            json!({"type":"state","lifecycle":self.lifecycle()}),
            None,
            None,
            false,
        )
    }

    pub(super) fn clear_attention(&mut self) -> Value {
        self.attention = None;
        self.state_event()
    }

    pub(super) fn restore_attention(&mut self, saved: &Value) -> Option<Value> {
        if self.attention.is_none()
            && self.active.is_empty()
            && let Some(reason @ ("response" | "finished")) = saved["reason"].as_str()
            && let Some(time) = saved["timestamp"].as_str()
        {
            let mut notice = self.make_attention(
                reason,
                saved["turnId"].as_str(),
                None,
                saved["preview"].as_str(),
                time,
            );
            if reason == "response" {
                notice["responseId"] = saved["requestId"].clone();
            }
            self.attention = Some(notice);
        }
        let attention = self.attention.clone()?;
        Some(self.envelope(
            json!({"type":"state","lifecycle":self.lifecycle()}),
            None,
            Some(attention),
            false,
        ))
    }

    pub(super) fn has_turn_status(&self) -> bool {
        !self.turn_status.is_null()
    }

    pub(super) fn observe_recorded_row(&mut self, row: HistoryRow) -> Option<Value> {
        if self.timeline.has_outcome(&row.item, row.turn.as_deref()) {
            return None;
        }
        let mut event = json!({"type":"timeline","item":row.item});
        if let Some(turn) = row.turn {
            event["turnId"] = json!(turn);
        }
        if let Some(message) = row.message {
            event["providerMessageId"] = json!(message);
        }
        Some(self.observe_at(event, row.time))
    }

    pub(super) fn observe(&mut self, event: Value) -> Value {
        self.observe_at(event, self.event_time())
    }

    fn observe_at(&mut self, mut event: Value, event_time: Option<String>) -> Value {
        event["provider"] = json!(self.provider);
        let wall_time = event_time.clone().unwrap_or_else(timestamp);
        let turn = event["turnId"].as_str();
        let mut row = None;
        let mut attention = None;
        match event["type"].as_str() {
            Some("turn_started") => {
                if let Some(turn) = turn
                    && !self.knows_turn(turn)
                {
                    self.active.push((turn.into(), event_time.clone()));
                }
                self.last_outcome = None;
                self.attention = None;
                self.turn_retry = Value::Null;
                self.turn_status = Value::Null;
            }
            Some("timeline") => {
                let item = &event["item"];
                if item["type"] == "user_message"
                    && let Some(stamp) = &event_time
                {
                    self.last_user_message = Some(stamp.clone());
                }
                if self.active.is_empty()
                    && event["newResponse"] == true
                    && item["type"] == "assistant_message"
                {
                    let mut notice = self.make_attention(
                        "response",
                        None,
                        None,
                        item["text"].as_str(),
                        &wall_time,
                    );
                    notice["responseId"] = json!(uuid::Uuid::new_v4());
                    attention = Some(notice);
                }
                let provider_message = event["providerMessageId"].as_str();
                row =
                    self.timeline
                        .append(item.clone(), event_time.clone(), turn, provider_message);
            }
            Some("turn_completed" | "turn_failed" | "turn_canceled") => {
                let notice = if event["type"] == "turn_failed" {
                    event["error"].as_str().map(|message| {
                        let mut notice = json!({"type":"error","message":message});
                        // A Host sentence reads in each device's language.
                        if let Some(said) = event.get("errorText") {
                            notice["messageText"] = said.clone();
                        }
                        notice
                    })
                } else {
                    event.get("notice").cloned()
                };
                if let Some(notice) = notice {
                    row = self.timeline.append(notice, event_time.clone(), turn, None);
                }
                if let Some(turn) = turn {
                    self.last_turn = Some(turn.into());
                    self.active.retain(|(id, _)| id != turn);
                    self.last_text = self.timeline.last_reply(turn).map(str::to_owned);
                }
                self.completed_turns = self.completed_turns.saturating_add(1);
                self.turn_retry = Value::Null;
                self.turn_status = Value::Null;
                if event.get("usage").is_some() {
                    self.usage = Some(event["usage"].clone());
                }
                if self.active.is_empty() {
                    let reason = if event["type"] == "turn_failed" {
                        "error"
                    } else {
                        "finished"
                    };
                    let body = event["error"].as_str().or(self.last_text.as_deref());
                    attention = Some(self.make_attention(reason, turn, None, body, &wall_time));
                }
                if let Some(millis) = recorded_millis(event_time.as_deref()) {
                    event["completedAt"] = json!(millis);
                }
                self.last_outcome = Some(event.clone());
            }
            Some("usage" | "usage_updated") => {
                self.usage = Some(event["usage"].clone());
                return self.state_event();
            }
            Some("usage_warning") => {
                self.usage_warning = event["warning"].clone();
                return self.state_event();
            }
            Some("warnings") => {
                self.warnings = event["warnings"].as_array().cloned().unwrap_or_default();
                return self.state_event();
            }
            Some("turn_status") => {
                self.turn_status = event["status"].clone();
                return self.state_event();
            }
            Some("turn_retry") => {
                self.turn_retry = event["retry"].clone();
                return self.state_event();
            }
            Some("permission_requested") => {
                let mut request = event["request"].clone();
                if let Some(id) = request["id"].as_str().map(str::to_owned) {
                    if let Some((_, pending)) = self.pending.iter_mut().find(|(key, _)| *key == id)
                    {
                        if let Some(requested_at) = pending.get("requestedAt") {
                            request["requestedAt"] = requested_at.clone();
                        }
                        *pending = request.clone();
                    } else {
                        if let Some(millis) = recorded_millis(event_time.as_deref()) {
                            request["requestedAt"] = json!(millis);
                        }
                        self.pending.push((id.clone(), request.clone()));
                    }
                    attention = Some(self.make_attention(
                        "permission",
                        turn,
                        Some(&id),
                        request["title"].as_str(),
                        &wall_time,
                    ));
                    event["request"] = request;
                }
            }
            Some("permission_resolved") => {
                if let Some(request) = event["requestId"].as_str() {
                    self.pending.retain(|(id, _)| id != request);
                    if self
                        .attention
                        .as_ref()
                        .is_some_and(|value| value["permissionRequestId"] == request)
                    {
                        self.attention = None;
                    }
                }
            }
            _ => {}
        }
        if let Some(attention) = &attention {
            self.attention = Some(attention.clone());
        }
        self.envelope(event, row, attention, true)
    }

    fn make_attention(
        &self,
        reason: &str,
        turn: Option<&str>,
        permission: Option<&str>,
        body: Option<&str>,
        now: &str,
    ) -> Value {
        let fallback = match reason {
            "permission" => "Agent needs permission",
            "error" => "Agent turn failed",
            _ => "Agent finished",
        };
        json!({
            "reason":reason,"turnId":turn,"timestamp":now,
            "notification":{"title":self.title.as_deref().or(self.native_title.as_deref()).unwrap_or(fallback),"body":body.unwrap_or(fallback)},
            "preview":body.is_some(),"permissionRequestId":permission,
        })
    }

    fn envelope(
        &mut self,
        event: Value,
        row: Option<Value>,
        attention: Option<Value>,
        stream: bool,
    ) -> Value {
        self.sequence += 1;
        self.updated = self.wall_time();
        let mut value = json!({
            "paneId":self.pane,"sessionId":self.native_id,"sequence":self.sequence,
            "agent":self.agent(),"runtime":self.runtime(),"lifecycle":self.lifecycle(),
            "activeTurns":self.active_turns(),"epoch":self.timeline.epoch(),
            "completedTurns":self.completed_turns,
            "event":event,"backgroundTasks":self.background,"availableModes":self.modes,"usage":self.usage,
        });
        if stream {
            value["stream"] = event;
        }
        if let Some(row) = row {
            value["row"] = row;
        }
        if let Some(attention) = attention {
            value["attention"] = attention;
        }
        if matches!(
            value["event"]["type"].as_str(),
            Some("turn_completed" | "turn_failed" | "turn_canceled")
        ) && let Some(text) = &self.last_text
        {
            value["completionText"] = json!(text);
        }
        value
    }
}

fn timestamp() -> String {
    format!("{:.3}", jiff::Timestamp::now())
}

fn recorded_millis(stamp: Option<&str>) -> Option<i64> {
    Some(stamp?.parse::<jiff::Timestamp>().ok()?.as_millisecond())
}

fn unknown_child() -> DaemonError {
    DaemonError::said(stoa_protocol::agent_text!(
        "daemonAgents.agents.subagentNotFound"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlapping_turns_and_prompts_have_independent_liveness() {
        let mut state = LiveState::new(
            PaneId::new(),
            "codex",
            "thread".into(),
            "/tmp".into(),
            &json!({}),
            json!({}),
            json!({}),
        );
        for turn in ["first", "second"] {
            state.observe(json!({"type":"turn_started","turnId":turn}));
        }
        state.observe(json!({"type":"timeline","turnId":"first","item":{"type":"assistant_message","text":"Done"}}));
        let completed = state.observe(json!({"type":"turn_completed","turnId":"first"}));
        assert_eq!(completed["activeTurns"], json!(["second"]));
        assert_eq!(completed["completionText"], "Done");
        assert!(completed.get("attention").is_none());
        let first_request = "2026-12-01T10:00:17.123Z";
        state.set_replay_time(first_request.into());
        state.observe(json!({"type":"permission_requested","turnId":"second","request":{"id":"allow","title":"Run"}}));
        state.set_replay_time("2026-12-01T10:00:20.000Z".into());
        state.observe(json!({"type":"permission_requested","turnId":"second","request":{"id":"a-later-id","title":"Read"}}));
        state.observe(json!({"type":"permission_requested","turnId":"second","request":{"id":"allow","title":"Run tests"}}));
        assert_eq!(state.snapshot()["pendingPermissions"][0]["id"], "allow");
        assert_eq!(
            state.snapshot()["pendingPermissions"][0]["requestedAt"],
            recorded_millis(Some(first_request)).unwrap()
        );
        assert_eq!(
            state.snapshot()["pendingPermissions"][0]["title"],
            "Run tests"
        );
        assert_eq!(
            state.snapshot()["pendingPermissions"][1]["id"],
            "a-later-id"
        );
        state.observe(json!({"type":"permission_resolved","requestId":"other","resolution":{"behavior":"deny"}}));
        assert_eq!(state.activity(true)["pendingPermissions"], 2);
        state.observe(json!({"type":"permission_resolved","requestId":"allow","resolution":{"behavior":"allow"}}));
        assert_eq!(
            state.snapshot()["pendingPermissions"][0]["id"],
            "a-later-id"
        );
        state.observe(json!({"type":"permission_resolved","requestId":"a-later-id","resolution":{"behavior":"allow"}}));
        assert_eq!(state.activity(true)["pendingPermissions"], 0);
        assert_eq!(state.completed_turns(), 1);
        assert_eq!(state.snapshot()["completedTurns"], 1);
        let failed = state.observe(json!({"type":"turn_failed","turnId":"second","error":"boom"}));
        assert_eq!(failed["completedTurns"], 2);
        assert_eq!(state.snapshot()["completedTurns"], 2);
        assert_eq!(
            failed["row"]["item"],
            json!({"type":"error","message":"boom"})
        );
        // The Host's own sentence keeps its key, so each device reads it in its own language.
        let said = stoa_protocol::agent_text!("daemonAgents.claude.processEnded");
        let error = said.0.clone();
        let ended = state.observe(super::super::turn_failed("third", &said.into()));
        assert_eq!(
            ended["row"]["item"],
            json!({"type":"error","message":error,
                "messageText":{"kind":"daemonAgents.claude.processEnded"}})
        );
    }

    #[test]
    fn fill_history_leaves_missing_timestamps_null_instead_of_using_opened_time() {
        let mut state = LiveState::new(
            PaneId::new(),
            "antigravity",
            "session-1".into(),
            "/tmp".into(),
            &json!({}),
            json!({}),
            json!({}),
        );
        state.fill_history(vec![
            HistoryRow {
                item: json!({"type":"user_message","text":"question"}),
                turn: Some("t1".into()),
                message: None,
                time: None,
            },
            HistoryRow {
                item: json!({"type":"assistant_message","text":"answer"}),
                turn: Some("t1".into()),
                message: None,
                time: None,
            },
        ]);
        let snapshot = state.snapshot();
        let rows = snapshot["timeline"]["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows[0]["timestamp"].is_null());
        assert!(rows[1]["timestamp"].is_null());
        assert!(snapshot["agent"]["lastUserMessageAt"].is_null());
    }

    #[test]
    fn replay_clock_preserves_recorded_times() {
        let mut state = LiveState::new(
            PaneId::new(),
            "antigravity",
            "session-2".into(),
            "/tmp".into(),
            &json!({}),
            json!({}),
            json!({}),
        );
        state.set_replay_time("2026-12-01T10:00:00.000Z".into());
        state.observe(json!({"type":"turn_started","turnId":"t1"}));
        state.observe(
            json!({"type":"timeline","turnId":"t1","item":{"type":"user_message","text":"hi"}}),
        );
        state.set_replay_time("2026-12-01T10:00:14.000Z".into());
        state.observe(json!({"type":"timeline","turnId":"t1","item":{"type":"assistant_message","text":"hello"}}));
        let ended_at = "2026-12-01T10:00:17.123Z";
        let ended_ms = ended_at
            .parse::<jiff::Timestamp>()
            .unwrap()
            .as_millisecond();
        state.set_replay_time(ended_at.into());
        let ended = state.observe(json!({"type":"turn_completed","turnId":"t1"}));
        assert_eq!(ended["event"]["completedAt"], ended_ms);
        assert_eq!(state.snapshot()["lastOutcome"]["completedAt"], ended_ms);

        state.end_replay();

        let rows = state.snapshot()["timeline"]["rows"]
            .as_array()
            .unwrap()
            .clone();
        assert_eq!(rows[0]["timestamp"], "2026-12-01T10:00:00.000Z");
        assert_eq!(rows[1]["timestamp"], "2026-12-01T10:00:14.000Z");
        assert_eq!(
            state.snapshot()["agent"]["lastUserMessageAt"],
            "2026-12-01T10:00:00.000Z"
        );
    }
}
