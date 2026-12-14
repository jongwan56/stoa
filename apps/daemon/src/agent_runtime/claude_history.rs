//! Project the conversation branch Claude Code will resume from its JSONL record.
use super::{
    claude_children::Facts,
    claude_live::tool_row,
    claude_messages::{
        TaskNotice, api_error_item, assistant_outcome, command_prompt, compaction, interrupted,
        local_output, outcome_row, peer_message, prompt_text,
    },
    claude_tools::{is_result, is_use, result_row},
    claude_unsupported, claude_usage,
    live_state::HistoryRow,
    timeline::RecordedOutcome,
};
use crate::{
    agent::{ShellEnvironment, native_claude, native_records},
    error::{DaemonError, DaemonResult},
};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
};
use uuid::Uuid;

/// Why a Claude Code conversation whose transcript is gone cannot reopen.
pub(crate) fn missing_transcript() -> (String, stoa_protocol::AgentText) {
    stoa_protocol::agent_text!("daemonAgents.recovery.claudeHistoryMissing")
}

/// Whether `said` is [`missing_transcript`].
pub(crate) fn is_missing_transcript(said: &stoa_protocol::AgentText) -> bool {
    said.kind == missing_transcript().1.kind
}

#[derive(Default)]
pub(super) struct History {
    pub title: Option<String>,
    /// A person named the session: its title is a rename, not the name it was forked with.
    pub has_custom_title: bool,
    /// The name Claude Code gave the session when it was forked or branched: recorded right after
    /// the copied conversation, before the session's own first message. It is the agent's name,
    /// not a person's, until a different one replaces it.
    pub fork_title: Option<String>,
    pub rows: Vec<HistoryRow>,
    pub children: Vec<RestoredChild>,
    /// The model of the last reply, which Claude Code resumes the conversation with.
    pub model: Option<String>,
    /// The UUID of the last entry on the projected branch, used as a checkpoint for live replay.
    pub last_uuid: Option<String>,
}

pub(super) enum Rewind {
    Fresh,
    Continue {
        leaf: String,
        history: History,
    },
    Copy {
        path: PathBuf,
        up_to: String,
        title: Option<String>,
    },
}

pub(super) async fn read(
    env: &ShellEnvironment,
    cwd: &Path,
    session: &str,
) -> DaemonResult<History> {
    hydrate(read_branch(env, cwd, session).await?).await
}

/// Reads the conversation branch up through `checkpoint` (when present in the transcript) so a
/// reattaching Daemon can replay live frames recorded after that checkpoint without duplication.
pub(super) async fn read_up_to(
    env: &ShellEnvironment,
    cwd: &Path,
    session: &str,
    checkpoint: Option<&str>,
) -> DaemonResult<History> {
    let mut branch = read_branch(env, cwd, session).await?;
    if let Some(leaf) = checkpoint
        && branch.parents.contains_key(leaf)
    {
        branch.checkpoint = Some(leaf.into());
        branch.pinned = true;
        branch.cleared = false;
    }
    hydrate(branch).await
}

pub(super) async fn before_prompt(
    env: &ShellEnvironment,
    cwd: &Path,
    session: &str,
    message: &str,
) -> DaemonResult<Rewind> {
    let mut branch = read_branch(env, cwd, session).await?;
    let prompt = branch.prompt_index(message)?;
    let Some(up_to) = branch.copy_anchor(prompt) else {
        return Ok(Rewind::Fresh);
    };
    let before_compaction = branch.entries[prompt + 1..]
        .iter()
        .any(|entry| entry["type"] == "system" && entry["subtype"] == "compact_boundary");
    if !before_compaction
        && let Some(leaf) = id(&branch.entries[prompt], "parentUuid").map(str::to_owned)
    {
        branch.checkpoint = Some(leaf.clone());
        branch.pinned = true;
        branch.cleared = false;
        return Ok(Rewind::Continue {
            leaf,
            history: hydrate(branch).await?,
        });
    }
    let title = branch
        .entries
        .iter()
        .rev()
        .filter(|entry| entry["type"] == "custom-title")
        .find_map(|entry| id(entry, "customTitle"))
        .map(str::to_owned);
    Ok(Rewind::Copy {
        path: branch.transcript.expect("loaded transcript"),
        up_to,
        title,
    })
}

pub(super) async fn fork_record(
    env: &ShellEnvironment,
    cwd: &Path,
    session: &str,
    before: Option<&str>,
) -> DaemonResult<(PathBuf, Option<String>)> {
    let branch = read_branch(env, cwd, session).await?;
    let up_to = if let Some(before) = before {
        Some(
            branch
                .copy_anchor(branch.prompt_index(before)?)
                .ok_or_else(|| {
                    DaemonError::said(stoa_protocol::agent_text!(
                        "daemonAgents.claude.forkReplyMissing"
                    ))
                })?,
        )
    } else {
        None
    };
    Ok((branch.transcript.expect("loaded transcript"), up_to))
}

async fn read_branch(env: &ShellEnvironment, cwd: &Path, session: &str) -> DaemonResult<Branch> {
    if Uuid::parse_str(session).is_err() {
        return Err(DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.claude.invalidSessionId"
        )));
    }
    let home = native_claude::config_dir(env);
    let folder = cwd.to_owned();
    let filename = format!("{session}.jsonl");
    native_records::read(move |deadline| {
        // Claude resolves an explicitly relative config directory from its working directory.
        let home = if home.is_absolute() {
            home
        } else {
            folder.join(home)
        };
        Some(load_branch(&home, &folder, &filename, deadline))
    })
    .await
    .ok_or_else(transcript_timeout)?
}

fn transcript_timeout() -> DaemonError {
    DaemonError::said(stoa_protocol::agent_text!(
        "daemonAgents.claude.historyTimeout"
    ))
}

fn load_branch(
    home: &Path,
    cwd: &Path,
    filename: &str,
    deadline: std::time::Instant,
) -> DaemonResult<Branch> {
    let file = native_claude::find_transcript_result(home, Some(cwd), filename, deadline)
        .map_err(|error| error.during(stoa_text::text!("daemonAgents.claude.historyNotFound")))?
        .ok_or_else(|| DaemonError::HistoryUnavailable(missing_transcript().into()))?;
    let mut branch = Branch {
        transcript: Some(file.clone()),
        ..Branch::default()
    };
    native_records::scan_result::<()>(&file, deadline, |raw| {
        if let Ok(entry) = serde_json::from_str::<Value>(raw)
            && entry["isSidechain"] != true
        {
            branch.append(entry);
        }
        None
    })
    .map_err(|error| {
        DaemonError::from(error).during(stoa_text::text!("daemonAgents.claude.historyUnreadable"))
    })?;
    if std::time::Instant::now() >= deadline {
        return Err(transcript_timeout());
    }
    Ok(branch)
}

#[derive(Default)]
struct Branch {
    transcript: Option<PathBuf>,
    entries: Vec<Value>,
    parents: HashMap<String, Parent>,
    last: Option<String>,
    checkpoint: Option<String>,
    pinned: bool,
    cleared: bool,
}

enum Parent {
    Link(String, bool),
    Root,
    Unknown,
}

impl Branch {
    fn prompt_index(&self, message: &str) -> DaemonResult<usize> {
        self.entries
            .iter()
            .position(|entry| {
                (user_prompt(entry) && entry["uuid"] == message)
                    || (entry["type"] == "attachment"
                        && entry["attachment"]["type"] == "queued_command"
                        && entry["attachment"]["source_uuid"] == message)
            })
            .ok_or_else(|| {
                DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.claude.messageNotFound"
                ))
            })
    }

    fn copy_anchor(&self, prompt: usize) -> Option<String> {
        if self.entries[prompt]["type"] == "attachment" {
            return id(&self.entries[prompt], "parentUuid").map(str::to_owned);
        }
        let leaf = id(&self.entries[prompt], "parentUuid")?;
        let ancestors = self.ancestors(leaf);
        self.entries[..prompt]
            .iter()
            .rev()
            .filter(|entry| entry["type"] == "assistant")
            .filter_map(|entry| id(entry, "uuid"))
            .find(|id| ancestors.contains(id))
            .map(str::to_owned)
    }

    fn append(&mut self, entry: Value) {
        match entry["type"].as_str() {
            Some("last-prompt") => {
                if let Some(leaf) = id(&entry, "leafUuid") {
                    self.pinned = entry["explicit"] == true
                        || (self.pinned && self.checkpoint.as_deref() == Some(leaf));
                    self.checkpoint = Some(leaf.into());
                    self.cleared = false;
                } else if entry.get("leafUuid") == Some(&Value::Null) && entry["explicit"] == true {
                    self.checkpoint = None;
                    self.pinned = false;
                    self.cleared = true;
                }
            }
            Some("user" | "assistant" | "attachment" | "system" | "progress") => {
                if let Some(uuid) = id(&entry, "uuid") {
                    self.index(uuid, &entry);
                }
            }
            _ => {}
        }
        self.entries.push(entry);
    }

    fn index(&mut self, uuid: &str, entry: &Value) {
        let compact = entry["type"] == "system" && entry["subtype"] == "compact_boundary";
        let parent = if let Some(parent) = id(entry, "parentUuid") {
            Parent::Link(parent.into(), user_prompt(entry))
        } else if compact {
            let logical =
                id(entry, "logicalParentUuid").filter(|key| self.parents.contains_key(*key));
            logical
                .or(self.last.as_deref())
                .map_or(Parent::Unknown, |parent| Parent::Link(parent.into(), false))
        } else if entry.get("parentUuid") == Some(&Value::Null) {
            Parent::Root
        } else {
            Parent::Unknown
        };
        self.parents.insert(uuid.into(), parent);
        if entry["type"] != "progress" && entry["subtype"] != "file_snapshot" {
            self.last = Some(uuid.into());
            self.pinned = false;
            self.cleared = false;
            if compact {
                self.checkpoint = None;
            }
        }
    }

    fn selected(self) -> Vec<Value> {
        if self.cleared {
            return self
                .entries
                .into_iter()
                .filter(|entry| id(entry, "uuid").is_none())
                .collect();
        }
        let mut head = self
            .checkpoint
            .as_deref()
            .filter(|leaf| self.parents.contains_key(*leaf));
        if let (Some(checkpoint), Some(last)) = (head, self.last.as_deref())
            && !self.pinned
            && self.ancestors(last).contains(checkpoint)
        {
            head = Some(last);
        }
        let Some(head) = head.or(self.last.as_deref()) else {
            return self.entries;
        };
        let active = self.ancestors(head);
        let mut visible = HashMap::new();
        let parents = &self.parents;
        // Finish computing verdicts before the entries move as they share IDs with the index.
        let keep = self
            .entries
            .iter()
            .map(|entry| {
                id(entry, "uuid")
                    .is_none_or(|uuid| visible_entry(uuid, parents, &active, &mut visible))
            })
            .collect::<Vec<_>>();
        self.entries
            .into_iter()
            .zip(keep)
            .filter_map(|(entry, keep)| keep.then_some(entry))
            .collect()
    }

    fn ancestors(&self, leaf: &str) -> HashSet<&str> {
        let mut ids = HashSet::new();
        let mut current = self.parents.get_key_value(leaf);
        while let Some((uuid, parent)) = current {
            if !ids.insert(uuid.as_str()) {
                break;
            }
            let Parent::Link(parent, _) = parent else {
                break;
            };
            current = self.parents.get_key_value(parent);
        }
        ids
    }
}

fn visible_entry<'a>(
    uuid: &str,
    parents: &'a HashMap<String, Parent>,
    active: &HashSet<&str>,
    previous: &mut HashMap<&'a str, bool>,
) -> bool {
    if active.contains(uuid) {
        return true;
    }
    let mut seen = HashSet::new();
    let mut current = parents.get_key_value(uuid);
    let mut verdict = true;
    while let Some((key, parent)) = current {
        if let Some(known) = previous.get(key.as_str()) {
            verdict = *known;
            break;
        }
        if !seen.insert(key.as_str()) {
            break;
        }
        match parent {
            Parent::Link(parent, prompt) => {
                if active.contains(parent.as_str()) {
                    verdict = !prompt;
                    break;
                }
                current = parents.get_key_value(parent);
            }
            Parent::Root => {
                verdict = false;
                break;
            }
            Parent::Unknown => break,
        }
    }
    previous.extend(seen.into_iter().map(|key| (key, verdict)));
    verdict
}

pub(super) fn user_prompt(entry: &Value) -> bool {
    if entry["type"] != "user" || entry["isMeta"] == true || entry["isCompactSummary"] == true {
        return false;
    }
    let content = &entry["message"]["content"];
    local_output(content).is_none()
        && interrupted(content).is_none()
        && (content.is_string()
            || content
                .as_array()
                .is_some_and(|blocks| !blocks.iter().any(|block| block["type"] == "tool_result")))
}

fn project(entries: Vec<Value>) -> History {
    let last_uuid = entries
        .iter()
        .rev()
        .find_map(|entry| id(entry, "uuid"))
        .map(str::to_owned);
    let model = entries
        .iter()
        .rev()
        .filter(|entry| entry["type"] == "assistant")
        .filter_map(|entry| id(&entry["message"], "model"))
        .find(|model| *model != "<synthetic>")
        .map(str::to_owned);
    let mut rows = Vec::new();
    let mut active_turn = None;
    let mut pending_failure = None;
    let mut calls = HashMap::<String, Value>::new();
    let mut agents = HashSet::new();
    let mut title = None;
    let mut generated = None;
    let mut copied = false;
    let mut own = false;
    let mut fork_title = None;
    for entry in entries {
        if entry.get("forkedFrom").is_some() {
            copied = true;
        } else if matches!(entry["type"].as_str(), Some("user" | "assistant")) {
            own = true;
        }
        let uuid = id(&entry, "uuid");
        let time = id(&entry, "timestamp")
            .filter(|stamp| stamp.parse::<jiff::Timestamp>().is_ok())
            .map(str::to_owned);
        let content = &entry["message"]["content"];
        let turn_before = active_turn.clone();
        let mut items = Vec::new();
        let mut outcome = assistant_outcome(&entry);
        if entry["type"] == "custom-title" {
            title = id(&entry, "customTitle").map(str::to_owned);
            if copied && !own {
                fork_title.clone_from(&title);
            }
        } else if entry["type"] == "ai-title" {
            generated = id(&entry, "aiTitle").map(str::to_owned);
        } else if entry["type"] == "system" && entry["subtype"] == "local_command" {
            if let Some(notices) = local_output(&entry["content"]) {
                items.extend(notices);
            } else if let Some(command) = entry["content"].as_str().and_then(|text| {
                // A command this session cannot run is recorded as it was typed.
                let typed = text.trim();
                command_prompt(text).or_else(|| typed.starts_with('/').then(|| typed.to_owned()))
            }) {
                active_turn = uuid.map(str::to_owned);
                items.push(json!({"type":"user_message","text":command,"messageId":uuid}));
            }
        } else if entry["type"] == "user"
            && let Some(notices) = local_output(content)
        {
            items.extend(notices);
        } else if entry["type"] == "user"
            && let Some(notices) = interrupted(content)
        {
            // In the turn it stopped.
            items.extend(notices);
            outcome = Some(RecordedOutcome::Interrupted);
        } else if entry["type"] == "user"
            && let Some(notice) = TaskNotice::recorded(&prompt_text(content), uuid)
        {
            // The turn it woke. A subagent's end shows in its own row and call.
            active_turn = uuid.map(str::to_owned);
            if notice.call.is_none_or(|call| !agents.contains(&call)) {
                items.push(notice.row);
            }
        } else if entry["type"] == "attachment" && entry["attachment"]["type"] == "queued_command" {
            items.extend(queued(&entry["attachment"], &agents));
        } else if entry["type"] == "user"
            && entry["origin"]["kind"] == "peer"
            && let Some(item) = peer_message(&entry["origin"], &prompt_text(content), uuid)
        {
            active_turn = uuid.map(str::to_owned);
            items.push(item);
        } else if user_prompt(&entry) {
            active_turn = uuid.map(str::to_owned);
            items.push(prompt_row(content, uuid));
        } else if outcome == Some(RecordedOutcome::Failed) {
            items.extend(api_error_item(&entry));
        } else if entry["type"] == "assistant" {
            for block in content.as_array().into_iter().flatten() {
                match block["type"].as_str() {
                    Some("text") if block["text"].is_string() => {
                        let mut item = json!({"type":"assistant_message","text":block["text"]});
                        if let Some(id) = id(&entry["message"], "id").or(uuid) {
                            item["messageId"] = json!(id);
                        }
                        items.push(item);
                    }
                    Some("thinking") if block["thinking"].is_string() => {
                        items.push(json!({"type":"reasoning","text":block["thinking"]}));
                    }
                    Some("text" | "thinking") => {}
                    _ if is_use(block) => {
                        if let Some(call) = id(block, "id") {
                            if matches!(block["name"].as_str(), Some("Agent" | "Task" | "Workflow"))
                            {
                                agents.insert(call.to_owned());
                            }
                            calls.insert(call.into(), block.clone());
                            items.push(tool_row(block, "running", Value::Null, false));
                        }
                    }
                    _ if is_result(block) => {
                        if let Some(tool) =
                            id(block, "tool_use_id").and_then(|call| calls.remove(call))
                        {
                            items.push(result_row(&tool, block));
                        }
                    }
                    _ => items.extend(claude_unsupported::block(block)),
                }
            }
        } else if entry["type"] == "user" {
            for block in content
                .as_array()
                .into_iter()
                .flatten()
                .filter(|block| is_result(block))
            {
                if let Some(tool) = id(block, "tool_use_id").and_then(|call| calls.remove(call)) {
                    items.push(result_row(&tool, block));
                }
            }
        } else if entry["type"] == "system" && entry["subtype"] == "compact_boundary" {
            items.push(compaction(&entry));
        } else {
            items.extend(claude_unsupported::record(&entry));
        }
        if active_turn != turn_before {
            rows.extend(pending_failure.take());
        }
        rows.extend(items.into_iter().map(|item| HistoryRow {
            item,
            turn: active_turn.clone(),
            message: uuid.map(str::to_owned),
            time: time.clone(),
        }));
        match outcome {
            Some(RecordedOutcome::Failed) => {
                pending_failure = Some(outcome_row(
                    &entry,
                    active_turn.as_deref(),
                    RecordedOutcome::Failed,
                ));
            }
            Some(RecordedOutcome::Interrupted) => {
                pending_failure = None;
                rows.push(outcome_row(
                    &entry,
                    active_turn.as_deref(),
                    RecordedOutcome::Interrupted,
                ));
            }
            None if entry["type"] == "assistant" => pending_failure = None,
            None => {}
        }
    }
    rows.extend(pending_failure);
    if !calls.is_empty() {
        for row in &mut rows {
            if row.item["type"] == "tool_call"
                && row.item["status"] == "running"
                && let Some(tool) = row.item["callId"].as_str().and_then(|id| calls.get(id))
            {
                row.item = tool_row(tool, "canceled", Value::Null, false);
            }
        }
    }
    History {
        has_custom_title: title.is_some() && title != fork_title,
        fork_title,
        title: title.or(generated),
        rows,
        children: Vec::new(),
        model,
        last_uuid,
    }
}

/// A person's prompt as its row: its words, a command as typed, and its images.
pub(super) fn prompt_row(content: &Value, message: Option<&str>) -> Value {
    let text = prompt_text(content);
    let text = command_prompt(&text).unwrap_or(text);
    let images = content.as_array().into_iter().flatten().filter(|block| block["type"] == "image")
        .map(|block| json!({"mimeType":block["source"]["media_type"].as_str().unwrap_or("image/png")}))
        .collect::<Vec<_>>();
    let mut item = json!({"type":"user_message","text":text});
    if let Some(message) = message {
        item["messageId"] = json!(message);
    }
    if !images.is_empty() {
        item["images"] = json!(images);
    }
    item
}

/// What Claude Code took in while a turn ran, in that turn: what a background task reported (a
/// subagent's end shows in its own row and call), another session's message, or a prompt the
/// person sent meanwhile, which is recorded only here.
fn queued(attachment: &Value, agents: &HashSet<String>) -> Option<Value> {
    let source = id(attachment, "source_uuid");
    let prompt = &attachment["prompt"];
    if let Some(notice) = TaskNotice::recorded(&prompt_text(prompt), source) {
        return notice
            .call
            .is_none_or(|call| !agents.contains(&call))
            .then_some(notice.row);
    }
    let origin = &attachment["origin"];
    if origin["kind"] == "peer" {
        return peer_message(origin, &prompt_text(prompt), source);
    }
    if origin.is_null() && attachment["commandMode"] == "prompt" {
        return Some(prompt_row(prompt, source));
    }
    Some(claude_unsupported::item(
        "attachment/queued_command",
        attachment,
    ))
}

pub(super) struct RestoredChild {
    pub task: String,
    pub id: String,
    pub metadata: Value,
    pub facts: Facts,
    pub rows: Vec<HistoryRow>,
}

async fn hydrate(branch: Branch) -> DaemonResult<History> {
    let transcript = branch.transcript.clone();
    let entries = branch.selected();
    native_records::read(move |deadline| {
        let children = transcript
            .as_deref()
            .map_or_else(Vec::new, |file| read_children(file, &entries, deadline));
        let mut history = project(entries);
        history.children = children;
        Some(history)
    })
    .await
    .ok_or_else(|| {
        DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.claude.restoreFailed"
        ))
    })
}

struct ChildFile {
    task: String,
    descriptor: Value,
    entries: Vec<Value>,
}

struct Call {
    owner: Option<String>,
    title: Option<String>,
    description: Option<String>,
    failed: bool,
    /// The total the call's result gave.
    tokens: Option<u64>,
}

fn read_children(path: &Path, root: &[Value], deadline: std::time::Instant) -> Vec<RestoredChild> {
    let mut files = child_files(path, None, deadline);
    let mut calls = HashMap::new();
    let mut legacy = HashMap::new();
    index_calls(root, None, &mut calls, &mut legacy);
    let mut resolved = Vec::new();
    while !files.is_empty() && std::time::Instant::now() < deadline {
        let before = files.len();
        let mut pending = Vec::new();
        for file in files {
            let canonical = id(&file.descriptor, "toolUseId")
                .or_else(|| legacy.get(&file.task).map(String::as_str))
                .filter(|id| calls.contains_key(*id))
                .map(str::to_owned);
            let Some(canonical) = canonical else {
                pending.push(file);
                continue;
            };
            let call = &calls[&canonical];
            let title = call
                .title
                .as_deref()
                .or_else(|| id(&file.descriptor, "agentType"));
            let description = call
                .description
                .as_deref()
                .or_else(|| id(&file.descriptor, "description"));
            let mut metadata = json!({"parentSubagentId":call.owner,"title":title,"description":description,
                "status":if call.failed {"failed"} else {"completed"},"toolCallId":canonical,
            });
            let last = file.entries.iter().rfind(|entry| {
                entry["type"] == "assistant" && entry["message"]["model"] != "<synthetic>"
            });
            let facts = Facts {
                title: title.map(str::to_owned),
                model: last
                    .and_then(|entry| id(&entry["message"], "model"))
                    .map(str::to_owned),
                effort: last
                    .and_then(|entry| id(entry, "effort"))
                    .map(str::to_owned),
                tokens: call
                    .tokens
                    .or_else(|| claude_usage::tokens(&last?["message"]["usage"])),
            };
            if let Some(Value::Object(words)) = facts.patch()
                && let Some(metadata) = metadata.as_object_mut()
            {
                metadata.extend(words);
            }
            index_calls(&file.entries, Some(&canonical), &mut calls, &mut legacy);
            let rows = project(file.entries).rows;
            resolved.push(RestoredChild {
                task: file.task,
                id: canonical,
                metadata,
                facts,
                rows,
            });
        }
        if pending.len() == before {
            break;
        }
        files = pending;
    }
    resolved
}

pub(super) async fn read_child_outcomes(
    env: &ShellEnvironment,
    cwd: &Path,
    session: &str,
    task: &str,
) -> Vec<HistoryRow> {
    let home = cwd.join(native_claude::config_dir(env));
    let cwd = cwd.to_owned();
    let filename = format!("{session}.jsonl");
    let task = task.to_owned();
    native_records::read(move |deadline| {
        let path = native_claude::find_transcript(&home, Some(&cwd), &filename, deadline)?;
        let file = child_files(&path, Some(&task), deadline).pop()?;
        Some(
            project(file.entries)
                .rows
                .into_iter()
                .filter(|row| row.item["type"] == "turn_outcome")
                .collect(),
        )
    })
    .await
    .unwrap_or_default()
}

fn child_files(
    path: &Path,
    task_filter: Option<&str>,
    deadline: std::time::Instant,
) -> Vec<ChildFile> {
    let directory = path.with_extension("").join("subagents");
    let mut folders = vec![directory.clone()];
    let mut files = Vec::new();
    while let Some(folder) = folders.pop() {
        if std::time::Instant::now() >= deadline {
            break;
        }
        let Ok(contents) = std::fs::read_dir(folder) else {
            continue;
        };
        for entry in contents.flatten() {
            if std::time::Instant::now() >= deadline {
                break;
            }
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() {
                if entry.file_name() != "workflows" {
                    folders.push(entry.path());
                }
                continue;
            }
            if !kind.is_file() {
                continue;
            }
            let name = entry.file_name();
            let Some(task) = name
                .to_str()
                .and_then(|name| name.strip_prefix("agent-"))
                .and_then(|name| name.strip_suffix(".jsonl"))
            else {
                continue;
            };
            if task_filter.is_some_and(|wanted| wanted != task) {
                continue;
            }
            let source = entry.path();
            let sidecar = source.with_extension("meta.json");
            let descriptor = std::fs::read_to_string(sidecar)
                .ok()
                .and_then(|data| serde_json::from_str(&data).ok())
                .unwrap_or(Value::Null);
            let mut branch = Branch::default();
            native_records::scan::<()>(&source, deadline, |line| {
                if let Ok(entry) = serde_json::from_str::<Value>(line)
                    && entry["agentId"].as_str().is_none_or(|id| id == task)
                {
                    branch.append(entry);
                }
                None
            });
            let entries = branch.selected();
            if !entries.is_empty() {
                files.push(ChildFile {
                    task: task.into(),
                    descriptor,
                    entries,
                });
                if task_filter.is_some() {
                    return files;
                }
            }
        }
    }
    files.sort_by(|left, right| left.task.cmp(&right.task));
    files
}

fn index_calls(
    entries: &[Value],
    owner: Option<&str>,
    calls: &mut HashMap<String, Call>,
    legacy: &mut HashMap<String, String>,
) {
    for entry in entries {
        for block in entry["message"]["content"].as_array().into_iter().flatten() {
            if block["type"] == "tool_use"
                && matches!(block["name"].as_str(), Some("Agent" | "Task"))
                && let Some(tool) = id(block, "id")
            {
                let input = &block["input"];
                calls.insert(
                    tool.into(),
                    Call {
                        owner: owner.map(str::to_owned),
                        title: id(input, "name")
                            .or_else(|| id(input, "subagent_type"))
                            .map(str::to_owned),
                        description: id(input, "description").map(str::to_owned),
                        failed: false,
                        tokens: None,
                    },
                );
            } else if block["type"] == "tool_result"
                && let Some(tool) = id(block, "tool_use_id")
                && let Some(call) = calls.get_mut(tool)
            {
                call.failed = block["is_error"] == true;
                call.tokens = entry["toolUseResult"]["totalTokens"].as_u64();
                let text = prompt_text(&block["content"]);
                if let Some(rest) = text.split("agentId:").nth(1) {
                    let id = rest
                        .trim_start()
                        .split(|ch: char| !(ch.is_ascii_alphanumeric() || ch == '-'))
                        .next()
                        .unwrap_or_default();
                    if !id.is_empty() {
                        legacy.insert(id.into(), tool.into());
                    }
                }
            }
        }
    }
}

fn id<'a>(entry: &'a Value, field: &str) -> Option<&'a str> {
    entry[field].as_str().filter(|text| !text.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn reads_only_the_requested_child_outcomes_with_native_turn_ids() {
        let root = std::env::temp_dir().join(format!("stoa-child-{}", Uuid::new_v4()));
        let session = Uuid::new_v4().to_string();
        let project = root.join("projects/work");
        let children = project.join(&session).join("subagents");
        let nested = children.join("nested");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(project.join(format!("{session}.jsonl")), "").unwrap();
        let child_rows = |task: &str| {
            let first = format!("{task}-one");
            let second = format!("{task}-two");
            [
                json!({"type":"user","agentId":task,"uuid":first,"parentUuid":null,
                    "message":{"content":"Check the document"}}),
                json!({"type":"user","agentId":task,"uuid":"stop-one","parentUuid":first,
                    "message":{"content":"[Request interrupted by user]"}}),
                json!({"type":"user","agentId":task,"uuid":second,"parentUuid":"stop-one",
                    "message":{"content":"Check it again"}}),
                json!({"type":"user","agentId":task,"uuid":"stop-two","parentUuid":second,
                    "message":{"content":"[Request interrupted by user for tool use]"}}),
            ]
            .iter()
            .map(|row| format!("{row}\n"))
            .collect::<String>()
        };
        std::fs::write(
            children.join("agent-neighbor.jsonl"),
            child_rows("neighbor"),
        )
        .unwrap();
        std::fs::write(nested.join("agent-wanted.jsonl"), child_rows("wanted")).unwrap();
        let env =
            ShellEnvironment::from([("CLAUDE_CONFIG_DIR".into(), root.display().to_string())]);
        let rows = read_child_outcomes(&env, &root, &session, "wanted").await;
        let outcomes = rows
            .iter()
            .map(|row| (row.turn.as_deref(), row.item["outcome"].as_str()))
            .collect::<Vec<_>>();
        assert_eq!(
            outcomes,
            [
                (Some("wanted-one"), Some("interrupted")),
                (Some("wanted-two"), Some("interrupted")),
            ]
        );
        assert!(
            read_child_outcomes(&env, &root, &session, "absent")
                .await
                .is_empty()
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn only_a_complete_transcript_lookup_can_settle_as_missing() {
        use std::time::{Duration, Instant};

        let config = std::env::temp_dir().join(format!("stoa-claude-history-{}", Uuid::now_v7()));
        std::fs::create_dir(&config).unwrap();
        let file = format!("{}.jsonl", Uuid::now_v7());
        let cwd = config.join("worktree");
        let start = Instant::now();
        assert!(matches!(
            load_branch(&config, &cwd, &file, start),
            Err(DaemonError::Said(_))
        ));
        assert!(matches!(
            load_branch(&config, &cwd, &file, start + Duration::from_secs(5)),
            Err(DaemonError::HistoryUnavailable(_))
        ));
        std::fs::remove_dir(&config).unwrap();
    }

    #[test]
    fn rewound_prompts_do_not_appear_in_the_resumed_branch() {
        let mut branch = Branch::default();
        for row in [
            json!({"type":"user","uuid":"root","parentUuid":null,"message":{"content":"start"}}),
            json!({"type":"assistant","uuid":"first","parentUuid":"root","message":{"content":[{"type":"text","text":"kept"}]}}),
            json!({"type":"user","uuid":"removed","parentUuid":"first","message":{"content":"abandoned"}}),
            json!({"type":"assistant","uuid":"old-answer","parentUuid":"removed","message":{"content":[{"type":"text","text":"also abandoned"}]}}),
            json!({"type":"last-prompt","explicit":true,"leafUuid":"first"}),
            json!({"type":"user","uuid":"latest","parentUuid":"first","message":{"content":"new branch"}}),
        ] {
            branch.append(row);
        }
        let text = project(branch.selected())
            .rows
            .into_iter()
            .map(|row| row.item["text"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>();
        assert_eq!(text, ["start", "kept", "new branch"]);
    }

    #[test]
    fn a_fork_is_born_with_claude_codes_name_and_a_later_one_is_a_rename() {
        let copied = |uuid: &str, kind: &str| {
            json!({"type":kind,"uuid":uuid,"forkedFrom":{"sessionId":"source","messageUuid":uuid},
                "message":{"content":"copied"}})
        };
        let named = |title: &str| json!({"type":"custom-title","customTitle":title});
        let own = json!({"type":"user","uuid":"own","message":{"content":"continue here"}});
        // The name recorded after the copied conversation, before the fork's own first message,
        // and the same name again later, are Claude Code's.
        let born = project(vec![
            copied("a", "user"),
            copied("b", "assistant"),
            named("first prompt (Branch)"),
            own.clone(),
            named("first prompt (Branch)"),
        ]);
        assert_eq!(born.title.as_deref(), Some("first prompt (Branch)"));
        assert_eq!(born.fork_title.as_deref(), Some("first prompt (Branch)"));
        assert!(!born.has_custom_title);
        // A different name after that is a person's.
        let renamed = project(vec![
            copied("a", "user"),
            named("first prompt (Branch)"),
            own.clone(),
            named("Login fix"),
        ]);
        assert!(renamed.has_custom_title);
        // A session that was never forked has no birth name: any name in it is a rename.
        let plain = project(vec![own, named("Login fix")]);
        assert_eq!(plain.fork_title, None);
        assert!(plain.has_custom_title);
    }

    #[test]
    fn the_resumed_model_is_the_last_real_reply_model() {
        let history = project(vec![
            json!({"type":"assistant","uuid":"a","message":{"model":"claude-sonnet-5-5","content":[]}}),
            json!({"type":"assistant","uuid":"b","message":{"model":"claude-opus-5-5","content":[]}}),
            json!({"type":"assistant","uuid":"c","message":{"model":"<synthetic>","content":[]}}),
        ]);
        assert_eq!(history.model.as_deref(), Some("claude-opus-5-5"));
        assert_eq!(project(Vec::new()).model, None);
    }

    #[test]
    fn a_background_tasks_end_wakes_a_turn_and_is_no_prompt() {
        let notice = |call: &str, uuid: &str| {
            json!({"type":"user","uuid":uuid,"message":{"content":format!(
                "<task-notification><tool-use-id>{call}</tool-use-id><status>completed</status></task-notification>")}})
        };
        let rows = project(vec![
            json!({"type":"assistant","uuid":"a","message":{"id":"m","content":[
                {"type":"tool_use","id":"agent","name":"Agent","input":{}}]}}),
            notice("shell", "b"),
            notice("agent", "c"),
            json!({"type":"assistant","uuid":"d","message":{"content":[{"type":"text","text":"Done"}]}}),
        ])
        .rows;
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[1].item["name"], "task_notification");
        assert_eq!(rows[2].turn.as_deref(), Some("c"));
    }

    #[test]
    fn a_stopped_turn_shows_the_interrupt_line_in_its_place() {
        let rows = project(vec![
            json!({"type":"user","uuid":"p","message":{"content":"run it"}}),
            json!({"type":"assistant","uuid":"a","message":{"content":[
                {"type":"tool_use","id":"t","name":"Bash","input":{"command":"sleep 20"}}]}}),
            json!({"type":"user","uuid":"i","message":{"content":[
                {"type":"text","text":"[Request interrupted by user for tool use]"}]}}),
            json!({"type":"user","uuid":"j","message":{"content":"[Request interrupted by user]"}}),
        ])
        .rows;
        let interrupts = rows
            .iter()
            .filter(|row| row.item["type"] == "notification")
            .collect::<Vec<_>>();
        assert_eq!(interrupts.len(), 2);
        for row in interrupts {
            assert_eq!(row.item["messageText"]["kind"], "claude.turnInterrupted");
            assert_eq!(row.turn.as_deref(), Some("p"));
        }
        assert!(!rows.iter().any(|row| row.item["type"] == "user_message"
            && row.item["text"].as_str().unwrap().starts_with("[Request")));
    }

    #[test]
    fn what_a_task_reported_during_a_turn_shows_in_it() {
        let event = "<task-notification>\n<task-id>m</task-id>\n\
            <summary>Monitor event: \"ticks\"</summary>\n<event>tick 1</event>\n</task-notification>";
        let rows = project(vec![
            json!({"type":"user","uuid":"p","message":{"content":"watch"}}),
            json!({"type":"attachment","uuid":"q","attachment":{"type":"queued_command",
                "prompt":event,"source_uuid":"s","commandMode":"task-notification"}}),
        ])
        .rows;
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[1].item["callId"], "task_notification_s");
        assert_eq!(rows[1].item["detail"]["label"], "Monitor event: \"ticks\"");
        assert_eq!(rows[1].turn.as_deref(), Some("p"));
    }

    #[test]
    fn a_prompt_sent_during_a_turn_shows_in_it() {
        let rows = project(vec![
            json!({"type":"user","uuid":"p","message":{"content":"deploy"}}),
            json!({"type":"attachment","uuid":"q","attachment":{"type":"queued_command",
                "prompt":[{"type":"text","text":"Ops first?"}],"source_uuid":"s",
                "commandMode":"prompt"}}),
            json!({"type":"system","uuid":"c","subtype":"local_command","content":"/status"}),
        ])
        .rows;
        assert_eq!(rows[1].item["type"], "user_message");
        assert_eq!(rows[1].item["text"], "Ops first?");
        assert_eq!(rows[1].item["messageId"], "s");
        assert_eq!(rows[1].turn.as_deref(), Some("p"));
        assert_eq!(rows[2].item["text"], "/status");
    }

    #[test]
    fn a_replay_shows_server_tools_and_what_it_cannot_draw() {
        let rows = project(vec![
            json!({"type":"assistant","uuid":"a","message":{"id":"m","content":[
                {"type":"server_tool_use","id":"s1","name":"web_search","input":{"query":"q"}}]}}),
            json!({"type":"assistant","uuid":"b","message":{"id":"m","content":[
                {"type":"web_search_tool_result","tool_use_id":"s1","content":[]},
                {"type":"new_block"}]}}),
            json!({"type":"system","uuid":"c","subtype":"turn_duration"}),
            json!({"type":"system","uuid":"d","subtype":"stop_hook_summary","hookCount":1,
                "hookErrors":["lint"]}),
            json!({"type":"attachment","uuid":"e","attachment":{"type":"nested_memory",
                "displayPath":"CLAUDE.md"}}),
            json!({"type":"attachment","uuid":"f","attachment":{"type":"todo_reminder"}}),
            json!({"type":"attachment","uuid":"g","attachment":{"type":"compact_file_reference"}}),
        ])
        .rows;
        let shown = rows
            .iter()
            .map(|row| {
                row.item["kind"]
                    .as_str()
                    .or_else(|| row.item["status"].as_str())
                    .or_else(|| row.item["message"].as_str())
                    .unwrap()
            })
            .collect::<Vec<_>>();
        assert_eq!(
            shown,
            [
                "running",
                "completed",
                "content/new_block",
                "Ran 1 stop hook\nStop hook error: lint",
                "Loaded CLAUDE.md",
                "attachment/compact_file_reference"
            ]
        );
    }
}
