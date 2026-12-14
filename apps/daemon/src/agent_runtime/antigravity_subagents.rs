//! Antigravity's subagents, read from the records agy keeps of them. Over ACP agy reports an
//! `invoke_subagent` call done at once and says nothing of the subagent's work. Each subagent is a
//! conversation of its own (`brain/<id>`): its parent lists it under
//! `.system_generated/subagents/<id>.json` (role, type, whether it was killed), the message that
//! opened it names the parent's call, and its `transcript.jsonl` records it step by step.
use super::{
    acp_extensions::Vendor, acp_live::tool_row, antigravity_images, antigravity_transcript,
    live_state::HistoryRow,
};
use crate::agent::{ShellEnvironment, native_records};
use notify::{RecursiveMode, Watcher};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::{Path, PathBuf},
    time::{Instant, SystemTime},
};
use tokio::sync::mpsc;
use uuid::Uuid;

/// How far a subagent's transcript says it got.
#[derive(Clone, Copy, Debug, PartialEq)]
enum State {
    /// It has a step to take or a call to finish.
    Working,
    /// Its last step answered without a call: it is done until a message wakes it.
    Finished,
    /// Its last step failed.
    Failed,
}

/// The size and time of a transcript, to read it again only when it changed.
type Version = Option<(u64, SystemTime)>;

#[derive(Clone, Default, PartialEq)]
struct Opening {
    /// The parent's call that started the subagent, as ACP named it.
    call: Option<String>,
    task: Option<String>,
}

/// One subagent as its records describe it; its opening and conversation only when asked for.
struct Found {
    id: String,
    parent: String,
    role: Option<String>,
    kind: Option<String>,
    killed: bool,
    version: Version,
    opening: Option<Opening>,
    conversation: Option<(Vec<HistoryRow>, State)>,
}

struct Known {
    version: Version,
    opening: Option<Opening>,
    items: Vec<Value>,
    state: State,
    /// Whether the agy process of this session runs it, so unfinished work is still going on.
    live: bool,
    descriptor: Value,
}

/// A subagent's new descriptor and the rows its conversation gained or changed.
pub(super) struct Change {
    pub id: String,
    pub descriptor: Option<Value>,
    pub rows: Vec<HistoryRow>,
}

/// The subagents of one Antigravity session, followed through their records. Their directories are
/// watched once the session has a subagent or starts one.
pub(super) struct Subagents {
    brain: PathBuf,
    root: String,
    known: HashMap<String, Known>,
    watch: Option<Watch>,
}

struct Watch {
    watcher: notify::RecommendedWatcher,
    watched: HashSet<PathBuf>,
    signal: mpsc::UnboundedReceiver<()>,
}

impl Subagents {
    pub(super) fn new(env: &ShellEnvironment, arguments: &[String], session: &str) -> Option<Self> {
        let brain = antigravity_images::session_brain_dir(env, arguments, session)?
            .parent()?
            .to_owned();
        Some(Self {
            brain,
            root: session.into(),
            known: HashMap::new(),
            watch: None,
        })
    }

    /// Watches the session's records from now on: a subagent is starting.
    pub(super) fn expect(&mut self) {
        if self.watch.is_some() {
            return;
        }
        let (send, signal) = mpsc::unbounded_channel();
        self.watch = notify::recommended_watcher(move |_| {
            let _ = send.send(());
        })
        .map(|watcher| Watch {
            watcher,
            watched: HashSet::new(),
            signal,
        })
        .map_err(|error| tracing::warn!(%error, "Cannot watch Antigravity subagent records"))
        .ok();
    }

    /// Waits until a record of the session's subagents may have changed.
    pub(super) async fn changed(&mut self) {
        let Some(watch) = self.watch.as_mut() else {
            return std::future::pending().await;
        };
        if watch.signal.recv().await.is_none() {
            return std::future::pending().await;
        }
        while watch.signal.try_recv().is_ok() {}
    }

    /// Reads what changed. `live` says the session's agy process is the one that runs what the
    /// records show now; a subagent left unfinished by an earlier process is not running.
    pub(super) async fn read(&mut self, live: bool) -> Vec<Change> {
        let mut changes = Vec::new();
        // A directory may disappear during registration. Reconcile once without trying it again
        // in this read.
        let mut attempted = HashSet::new();
        loop {
            let seen = self
                .known
                .iter()
                .map(|(id, known)| (id.clone(), (known.version, known.opening.is_some())))
                .collect::<HashMap<_, _>>();
            let (brain, root) = (self.brain.clone(), self.root.clone());
            let found = native_records::read(move |stop| Some(read(&brain, &root, &seen, stop)))
                .await
                .unwrap_or_default();
            if !found.is_empty() {
                self.expect();
            }
            // FSEvents restarts its stream when the watch set changes. Read across that gap,
            // including when registration failed after the stream was stopped.
            let reconfigured = self.watch(&found, &mut attempted);
            changes.extend(
                found
                    .into_iter()
                    .filter_map(|found| self.apply(found, live)),
            );
            if !reconfigured {
                return changes;
            }
        }
    }

    fn watch(&mut self, found: &[Found], attempted: &mut HashSet<PathBuf>) -> bool {
        let Some(watch) = self.watch.as_mut() else {
            return false;
        };
        let conversations = std::iter::once((self.root.as_str(), false))
            .chain(found.iter().map(|found| (found.id.as_str(), true)));
        let pending = conversations
            .flat_map(|(id, child)| {
                let records = self.brain.join(id).join(".system_generated");
                let mut directories = vec![records.join("subagents"), records.clone()];
                if child {
                    directories.push(records.join("logs"));
                }
                directories
            })
            .filter(|directory| {
                !watch.watched.contains(directory)
                    && directory.is_dir()
                    && attempted.insert(directory.clone())
            })
            .collect::<Vec<_>>();
        if pending.is_empty() {
            return false;
        }

        let mut registration = watch.watcher.paths_mut();
        let mut added = Vec::new();
        for path in pending {
            match registration.add(&path, RecursiveMode::NonRecursive) {
                Ok(()) => added.push(path),
                Err(error) => {
                    tracing::warn!(%error, "Cannot add Antigravity record directory watch")
                }
            }
        }
        match registration.commit() {
            Ok(()) => watch.watched.extend(added),
            Err(error) => {
                tracing::warn!(%error, "Cannot update Antigravity record watches");
                self.watch = None;
            }
        }
        true
    }

    fn apply(&mut self, found: Found, live: bool) -> Option<Change> {
        let known = self.known.entry(found.id.clone()).or_insert_with(|| Known {
            version: None,
            opening: None,
            items: Vec::new(),
            state: State::Working,
            live,
            descriptor: Value::Null,
        });
        if let Some(opening) = found.opening {
            known.opening = Some(opening);
        }
        let mut rows = Vec::new();
        if let Some((conversation, state)) = found.conversation {
            // A transcript that grows while it is followed is this process's work.
            known.live |= live;
            known.version = found.version;
            known.state = state;
            let items = conversation
                .iter()
                .map(|row| row.item.clone())
                .collect::<Vec<_>>();
            rows = conversation
                .into_iter()
                .enumerate()
                .filter(|(index, row)| known.items.get(*index) != Some(&row.item))
                .map(|(_, row)| row)
                .collect();
            known.items = items;
        }
        let status = if found.killed {
            "canceled"
        } else {
            match known.state {
                State::Finished => "completed",
                State::Failed => "failed",
                State::Working if known.live => "running",
                // The process that ran it is gone.
                State::Working => "canceled",
            }
        };
        let opening = known.opening.clone().unwrap_or_default();
        let descriptor = json!({
            "title":found.role.as_ref().or(found.kind.as_ref()),
            // The track's facts line: the role agy gave it, and its type.
            "subtitle":found.role.as_ref().zip(found.kind.as_ref())
                .map(|(role, kind)| format!("{role} · {kind}")),
            "description":opening.task,"status":status,"toolCallId":opening.call,
            "parentSubagentId":(found.parent != self.root).then_some(&found.parent),
        });
        let descriptor = (descriptor != known.descriptor).then(|| {
            known.descriptor = descriptor.clone();
            descriptor
        });
        (descriptor.is_some() || !rows.is_empty()).then_some(Change {
            id: found.id,
            descriptor,
            rows,
        })
    }
}

/// The session's subagents and theirs, each read again only where its records changed.
fn read(
    brain: &Path,
    root: &str,
    seen: &HashMap<String, (Version, bool)>,
    stop: Instant,
) -> Vec<Found> {
    let mut found = Vec::new();
    let mut parents = VecDeque::from([root.to_owned()]);
    while let Some(parent) = parents.pop_front() {
        let mut children = spawned(brain, &parent);
        let names = children
            .iter()
            .filter_map(|child| Some((child.id.clone(), child.role.clone()?)))
            .collect::<HashMap<_, _>>();
        for child in &mut children {
            let records = brain.join(&child.id).join(".system_generated");
            let transcript = records.join("logs").join("transcript.jsonl");
            child.version = std::fs::metadata(&transcript).ok().map(|meta| {
                (
                    meta.len(),
                    meta.modified().unwrap_or(SystemTime::UNIX_EPOCH),
                )
            });
            let (version, opened) = seen.get(&child.id).copied().unwrap_or((None, false));
            if !opened {
                child.opening = opening(&records.join("messages"), &parent);
            }
            if child.version.is_some() && child.version != version {
                child.conversation = Some(conversation(&transcript, &parent, &names, stop));
            }
            parents.push_back(child.id.clone());
        }
        found.extend(children);
    }
    found
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Listed {
    conversation_id: String,
    #[serde(default)]
    subagent_descriptor: Descriptor,
    state: Option<String>,
    spawn_step_index: Option<u64>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Descriptor {
    type_name: Option<String>,
    role: Option<String>,
}

/// The subagents a conversation started, in the order it started them.
fn spawned(brain: &Path, parent: &str) -> Vec<Found> {
    let directory = brain
        .join(parent)
        .join(".system_generated")
        .join("subagents");
    let mut listed = std::fs::read_dir(directory)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let listed: Listed = serde_json::from_slice(&std::fs::read(entry.path()).ok()?).ok()?;
            // The ID names a directory; take nothing else as a path.
            Uuid::parse_str(&listed.conversation_id).ok()?;
            let born = entry.metadata().and_then(|meta| meta.created()).ok();
            Some((listed.spawn_step_index, born, listed))
        })
        .collect::<Vec<_>>();
    listed.sort_by_key(|(step, born, _)| (*step, *born));
    let text = |value: Option<String>| value.filter(|value| !value.trim().is_empty());
    listed
        .into_iter()
        .map(|(_, _, listed)| Found {
            id: listed.conversation_id,
            parent: parent.into(),
            role: text(listed.subagent_descriptor.role),
            kind: text(listed.subagent_descriptor.type_name),
            killed: listed.state.as_deref() == Some("SUBAGENT_STATE_KILLED"),
            version: None,
            opening: None,
            conversation: None,
        })
        .collect()
}

/// The parent's message that opened the subagent: the `invoke_subagent` call it came from and the
/// task it gave.
fn opening(messages: &Path, parent: &str) -> Option<Opening> {
    std::fs::read_dir(messages)
        .ok()?
        .flatten()
        .filter_map(|entry| {
            serde_json::from_slice::<Value>(&std::fs::read(entry.path()).ok()?).ok()
        })
        .filter(|message| {
            message["sender"] == parent
                && message["sourceMetadata"]["tool"]["toolCall"]["name"] == "invoke_subagent"
        })
        .min_by(|left, right| {
            let time = |message: &Value| message["timestamp"].as_str().map(str::to_owned);
            time(left).cmp(&time(right))
        })
        .map(|message| Opening {
            call: message["sourceMetadata"]["tool"]["toolCall"]["id"]
                .as_str()
                .map(str::to_owned),
            task: message["content"].as_str().map(str::to_owned),
        })
}

#[derive(Deserialize)]
struct Step {
    step_index: u64,
    #[serde(rename = "type")]
    kind: String,
    status: Option<String>,
    created_at: Option<String>,
    content: Option<String>,
    thinking: Option<String>,
    error: Option<String>,
    #[serde(default)]
    tool_calls: Vec<Call>,
    #[serde(default)]
    media: Vec<Media>,
    input_tokens: Option<u64>,
    cache_read_tokens: Option<u64>,
}

#[derive(Deserialize)]
struct Call {
    name: String,
    #[serde(default)]
    args: Map<String, Value>,
}

#[derive(Deserialize)]
struct Media {
    #[serde(default)]
    uri: String,
}

fn conversation(
    transcript: &Path,
    parent: &str,
    names: &HashMap<String, String>,
    stop: Instant,
) -> (Vec<HistoryRow>, State) {
    let mut steps = Vec::new();
    native_records::scan::<()>(transcript, stop, |line| {
        if let Ok(step) = serde_json::from_str::<Step>(line) {
            steps.push(step);
        }
        None
    });
    project(&steps, parent, names)
}

/// A subagent's conversation as rows: messages it received, its thinking and words, and its tool
/// calls with what each returned.
fn project(
    steps: &[Step],
    parent: &str,
    names: &HashMap<String, String>,
) -> (Vec<HistoryRow>, State) {
    let mut rows = Vec::new();
    // The calls still waiting for their results, in the order the model made them.
    let mut awaiting: VecDeque<(usize, Value)> = VecDeque::new();
    let mut opened = false;
    let mut state = State::Working;
    for step in steps {
        let time = step
            .created_at
            .as_deref()
            .and_then(antigravity_transcript::stamp);
        let add = |rows: &mut Vec<HistoryRow>, item: Value| {
            rows.push(HistoryRow {
                item,
                turn: None,
                message: None,
                time: time.clone(),
            });
        };
        match step.kind.as_str() {
            "SYSTEM_MESSAGE" => {
                for (sender, body) in messages(step.content.as_deref().unwrap_or_default()) {
                    state = State::Working;
                    let mut item = json!({"type":"user_message","text":body});
                    if sender != parent {
                        let name = names.get(sender).map_or(sender, String::as_str);
                        item["sender"] = json!({"kind":"agent","name":name});
                    } else if opened {
                        item["sender"] = json!({"kind":"agent","name":parent,"role":"coordinator"});
                    }
                    opened = true;
                    add(&mut rows, item);
                }
            }
            "USER_INPUT" => {
                state = State::Working;
                awaiting.clear();
                let text = antigravity_images::extract_user_request(
                    step.content.as_deref().unwrap_or_default(),
                );
                add(&mut rows, json!({"type":"user_message","text":text}));
            }
            "PLANNER_RESPONSE" => {
                awaiting.clear();
                if let Some(thinking) = text(&step.thinking) {
                    add(&mut rows, json!({"type":"reasoning","text":thinking}));
                }
                if let Some(content) = text(&step.content) {
                    add(
                        &mut rows,
                        json!({"type":"assistant_message","text":content,
                            "messageId":antigravity_images::prompt_id(step.step_index)}),
                    );
                }
                state = if step.status.as_deref() == Some("ERROR") {
                    let message = step.error.as_deref().unwrap_or("Antigravity step failed");
                    add(&mut rows, json!({"type":"error","message":message}));
                    State::Failed
                } else if step.tool_calls.is_empty() {
                    State::Finished
                } else {
                    State::Working
                };
                for (index, call) in step.tool_calls.iter().enumerate() {
                    let input = call
                        .args
                        .iter()
                        .map(|(key, value)| (key.clone(), argument(value)))
                        .collect::<Map<_, _>>();
                    let mut data = json!({"name":call.name,"title":call.name,
                        "rawInput":input,"status":"in_progress"});
                    if let Some(path) = input.get("Path").and_then(Value::as_str) {
                        data["locations"] = json!([{"path":path}]);
                    }
                    let id = format!("{}:{index}", antigravity_images::prompt_id(step.step_index));
                    let Some(item) = tool_row(Vendor::Antigravity, &id, &data, None) else {
                        continue;
                    };
                    data["toolCallId"] = json!(id);
                    awaiting.push_back((rows.len(), data));
                    add(&mut rows, item);
                }
            }
            "GENERIC" => {
                state = State::Working;
                if let Some((row, mut data)) = awaiting.pop_front() {
                    data["status"] = json!(match step.status.as_deref() {
                        Some("DONE") => "completed",
                        Some("RUNNING") => "in_progress",
                        _ => "failed",
                    });
                    if let Some(time) = &time {
                        rows[row].time = Some(time.clone());
                    }
                    rows[row].item = result(data, step);
                }
            }
            "CHECKPOINT" => add(
                &mut rows,
                antigravity_transcript::compaction(
                    false,
                    step.input_tokens
                        .zip(step.cache_read_tokens)
                        .map(|(input, cached)| input + cached)
                        .or(step.input_tokens),
                ),
            ),
            _ => {}
        }
    }
    (rows, state)
}

/// A call's row once its result step came: its output without agy's times, an image it generated
/// drawn, and other files it recorded listed under the output.
fn result(mut data: Value, step: &Step) -> Value {
    let files = step
        .media
        .iter()
        .filter(|media| !media.uri.is_empty())
        .map(|media| media.uri.strip_prefix("file://").unwrap_or(&media.uri))
        .collect::<Vec<_>>();
    let mut output = untimed(step.content.as_deref().unwrap_or_default()).to_owned();
    let generated = data["name"] == "generate_image" && data["status"] == "completed";
    if !generated && data["name"] != "read_file" && !files.is_empty() {
        output = [output.as_str(), &files.join("\n")].join("\n\n");
    }
    data["rawOutput"] = json!(output.trim_end());
    let id = data["toolCallId"].as_str().unwrap_or_default().to_owned();
    let Some(mut item) = tool_row(Vendor::Antigravity, &id, &data, None) else {
        return Value::Null;
    };
    if let Some(path) = files.first().filter(|_| generated) {
        item["detail"] = json!({"type":"image_generation","path":path});
    }
    if item["status"] == "failed" {
        let message = step.error.as_deref().unwrap_or("Agent tool failed");
        item["error"] = json!({"message":message,"output":data["rawOutput"]});
    }
    item
}

/// agy writes each argument as JSON text: `"\"README.md\""`, `"5000"`.
fn argument(value: &Value) -> Value {
    value
        .as_str()
        .and_then(|text| serde_json::from_str(text).ok())
        .unwrap_or_else(|| value.clone())
}

fn text(value: &Option<String>) -> Option<&str> {
    value
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

/// A result without the `Created At`/`Completed At` lines agy puts above it.
fn untimed(mut text: &str) -> &str {
    while text.starts_with("Created At: ") || text.starts_with("Completed At: ") {
        text = text.split_once('\n').map_or("", |(_, after)| after);
    }
    text
}

/// The messages a system message delivered: who sent each and what it said.
fn messages(content: &str) -> Vec<(&str, &str)> {
    const HEAD: &str = "[Message] ";
    let body = content
        .split_once("<SYSTEM_MESSAGE>\n")
        .map_or(content, |(_, body)| body);
    let body = body
        .rsplit_once("\n</SYSTEM_MESSAGE>")
        .map_or(body, |(body, _)| body);
    let mut found = Vec::new();
    let mut rest = body;
    while let Some(start) = rest.find(HEAD) {
        let message = &rest[start + HEAD.len()..];
        let end = message.find(&format!("\n{HEAD}")).unwrap_or(message.len());
        let (message, after) = message.split_at(end);
        rest = after;
        let Some((fields, said)) = message.split_once(" content=") else {
            continue;
        };
        if let Some(sender) = fields
            .split(' ')
            .find_map(|field| field.strip_prefix("sender="))
        {
            found.push((sender, said));
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    const PARENT: &str = "fad60298-18ee-4ae5-b226-778b86c81b5b";
    const CHILD: &str = "497bab18-6a9e-4885-9a44-14678bebdb3d";

    fn message(sender: &str, content: &str) -> String {
        format!(
            "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-02T01:43:30Z sender={sender} priority=MESSAGE_PRIORITY_HIGH content={content}\n</SYSTEM_MESSAGE>"
        )
    }

    /// The steps of agy 1.5.21's research subagent that read two files and reported them.
    fn transcript() -> Vec<Value> {
        vec![
            json!({"step_index":0,"source":"SYSTEM","type":"SYSTEM_MESSAGE","status":"DONE",
                "created_at":"2026-12-02T01:43:30Z","content":message(PARENT,"Read README.md and notes.txt.")}),
            json!({"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE",
                "created_at":"2026-12-02T01:43:30Z","thinking":"Reading both.",
                "tool_calls":[{"name":"read_file","args":{"Path":"\"/w/README.md\""}},
                    {"name":"run_command","args":{"CommandLine":"\"cat notes.txt\"","WaitMsBeforeAsync":"5000"}}]}),
            json!({"step_index":2,"source":"MODEL","type":"GENERIC","status":"DONE",
                "created_at":"2026-12-02T01:43:34Z",
                "content":"Created At: 2026-12-02T10:43:34+09:00\nCompleted At: 2026-12-02T10:43:34+09:00\nShowing lines 1-1 of 1\n1: # probe"}),
            json!({"step_index":3,"source":"MODEL","type":"GENERIC","status":"DONE",
                "created_at":"2026-12-02T01:43:35Z",
                "content":"Created At: x\nCommand exited with code 0.\n\nCommand output:\nhello\n"}),
            json!({"step_index":4,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE",
                "created_at":"2026-12-02T01:43:36Z",
                "tool_calls":[{"name":"generate_image","args":{"ImageName":"\"red\""}}]}),
            json!({"step_index":5,"source":"MODEL","type":"GENERIC","status":"DONE",
                "created_at":"2026-12-02T01:43:40Z",
                "content":"Created At: x\nGenerated image is saved at /b/p/red_1.jpg.",
                "media":[{"mime_type":"image/jpeg","uri":"file:///b/p/red_1.jpg"}]}),
            json!({"step_index":6,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE",
                "created_at":"2026-12-02T01:43:42Z","content":"Reported the contents."}),
        ]
    }

    fn steps(lines: &[Value]) -> Vec<Step> {
        lines
            .iter()
            .map(|line| serde_json::from_value(line.clone()).unwrap())
            .collect()
    }

    #[test]
    fn a_transcript_is_the_subagents_conversation() {
        let (rows, state) = project(&steps(&transcript()), PARENT, &HashMap::new());
        assert_eq!(state, State::Finished);
        let items = rows.iter().map(|row| &row.item).collect::<Vec<_>>();
        assert_eq!(
            items[0],
            &json!({"type":"user_message","text":"Read README.md and notes.txt."})
        );
        assert_eq!(
            items[1],
            &json!({"type":"reasoning","text":"Reading both."})
        );
        assert_eq!(items[2]["status"], "completed");
        assert_eq!(
            items[2]["detail"],
            json!({"type":"read","filePath":"/w/README.md","content":"# probe","offset":1})
        );
        assert_eq!(
            items[3]["detail"],
            json!({"type":"shell","command":"cat notes.txt","output":"hello","exitCode":0})
        );
        assert_eq!(
            items[4]["detail"],
            json!({"type":"image_generation","path":"/b/p/red_1.jpg"})
        );
        assert_eq!(
            items[5],
            &json!({"type":"assistant_message","text":"Reported the contents.","messageId":"step:6"})
        );
        // A call takes the time its result began.
        assert_eq!(rows[3].time.as_deref(), Some("2026-12-02T01:43:35.000Z"));
        assert_eq!(rows[0].time.as_deref(), Some("2026-12-02T01:43:30.000Z"));
    }

    #[test]
    fn unfinished_failed_and_later_messages_read_as_agy_left_them() {
        let mut lines = transcript();
        lines.truncate(2);
        let (rows, state) = project(&steps(&lines), PARENT, &HashMap::new());
        assert_eq!(state, State::Working);
        assert_eq!(rows[2].item["status"], "running");

        let mut lines = transcript();
        lines.push(
            json!({"step_index":7,"type":"SYSTEM_MESSAGE","status":"DONE",
            "content":message(PARENT,"One more thing.")}),
        );
        lines.push(
            json!({"step_index":8,"type":"SYSTEM_MESSAGE","status":"DONE",
            "content":message("09b78aaf-ae2c-4249-b7ce-21cc49c5a982","From a sibling.")}),
        );
        lines.push(
            json!({"step_index":9,"type":"PLANNER_RESPONSE","status":"ERROR",
            "error":"stream reading error"}),
        );
        let names = HashMap::from([(
            "09b78aaf-ae2c-4249-b7ce-21cc49c5a982".to_owned(),
            "Auditor".to_owned(),
        )]);
        let (rows, state) = project(&steps(&lines), PARENT, &names);
        assert_eq!(state, State::Failed);
        let tail = rows[rows.len() - 3..]
            .iter()
            .map(|row| row.item.clone())
            .collect::<Vec<_>>();
        assert_eq!(
            tail,
            vec![
                json!({"type":"user_message","text":"One more thing.",
                    "sender":{"kind":"agent","name":PARENT,"role":"coordinator"}}),
                json!({"type":"user_message","text":"From a sibling.",
                    "sender":{"kind":"agent","name":"Auditor"}}),
                json!({"type":"error","message":"stream reading error"}),
            ]
        );
    }

    #[test]
    fn a_failed_call_keeps_agy_error_and_other_files_are_listed() {
        let lines = vec![
            json!({"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE",
                "tool_calls":[{"name":"generate_image","args":{}},{"name":"capture","args":{}}]}),
            json!({"step_index":2,"type":"GENERIC","status":"ERROR",
                "error":"image failed to generate: 503","content":"Created At: x\nEncountered error"}),
            json!({"step_index":3,"type":"GENERIC","status":"DONE","content":"Saved.",
                "media":[{"mime_type":"image/png","uri":"file:///b/c/shot.png"}]}),
        ];
        let (rows, _) = project(&steps(&lines), PARENT, &HashMap::new());
        assert_eq!(rows[0].item["status"], "failed");
        assert_eq!(
            rows[0].item["error"]["message"],
            "image failed to generate: 503"
        );
        assert_eq!(rows[0].item["detail"]["type"], "unknown");
        assert_eq!(
            rows[1].item["detail"],
            json!({"type":"unknown","input":{},"output":"Saved.\n\n/b/c/shot.png"})
        );
    }

    #[test]
    fn system_messages_without_a_sender_are_not_messages() {
        assert!(
            messages("<SYSTEM_MESSAGE>\nReminder: work efficiently.\n</SYSTEM_MESSAGE>").is_empty()
        );
        assert_eq!(
            messages(&format!(
                "{}\n[Message] timestamp=t sender=b priority=P content=two\nlines",
                message("a", "one")
                    .strip_suffix("\n</SYSTEM_MESSAGE>")
                    .unwrap()
            )),
            vec![("a", "one"), ("b", "two\nlines")]
        );
    }

    fn write(path: &Path, lines: &[Value]) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut file = std::fs::File::create(path).unwrap();
        for line in lines {
            writeln!(file, "{line}").unwrap();
        }
    }

    #[tokio::test]
    async fn records_list_link_and_follow_a_sessions_subagents() {
        let home = std::env::temp_dir().join(format!("stoa-agy-subagents-{}", Uuid::now_v7()));
        let brain = home.join(".gemini/antigravity-cli/brain");
        let parent = brain.join(PARENT).join(".system_generated");
        let child = brain.join(CHILD).join(".system_generated");
        std::fs::create_dir_all(parent.join("subagents")).unwrap();
        std::fs::write(
            parent.join("subagents").join(format!("{CHILD}.json")),
            json!({"conversationId":CHILD,"subagentDescriptor":{"typeName":"research","role":"File Reader"},
                "state":"SUBAGENT_STATE_ALIVE","spawnStepIndex":2})
            .to_string(),
        )
        .unwrap();
        std::fs::create_dir_all(child.join("messages")).unwrap();
        std::fs::write(
            child.join("messages/40c1d207.json"),
            json!({"recipient":CHILD,"sender":PARENT,"timestamp":"2026-12-02T01:43:30.678608Z",
                "content":"Read README.md and notes.txt.",
                "sourceMetadata":{"tool":{"conversationId":PARENT,"toolCall":{
                    "id":"call_5789955401187942273","name":"invoke_subagent"}}}})
            .to_string(),
        )
        .unwrap();
        let log = child.join("logs/transcript.jsonl");
        write(&log, &transcript()[..2]);
        let env = ShellEnvironment::from([("HOME".into(), home.to_str().unwrap().into())]);
        let mut subagents = Subagents::new(&env, &["acp".into()], PARENT).unwrap();

        // Reopened from the records: the process that ran the unfinished subagent is gone.
        let changes = subagents.read(false).await;
        assert_eq!(changes.len(), 1);
        assert_eq!(
            changes[0].descriptor,
            Some(
                json!({"title":"File Reader","subtitle":"File Reader · research",
                "description":"Read README.md and notes.txt.","status":"canceled",
                "toolCallId":"call_5789955401187942273","parentSubagentId":null})
            )
        );
        assert_eq!(changes[0].rows.len(), 4);
        assert!(subagents.read(false).await.is_empty());

        // agy goes on writing it: it runs, and only the changed and new rows come.
        let mut lines = transcript();
        lines.truncate(3);
        write(&log, &lines);
        let changes = subagents.read(true).await;
        assert_eq!(changes[0].descriptor.as_ref().unwrap()["status"], "running");
        assert_eq!(changes[0].rows.len(), 1);
        assert_eq!(changes[0].rows[0].item["status"], "completed");

        write(&log, &transcript());
        let changes = subagents.read(true).await;
        assert_eq!(
            changes[0].descriptor.as_ref().unwrap()["status"],
            "completed"
        );
        assert_eq!(changes[0].rows.len(), 3);

        std::fs::remove_dir_all(home).unwrap();
    }
}
