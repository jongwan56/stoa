//! Task announcements and child streams from Claude Code.
use super::{
    claude_history::{prompt_row, user_prompt},
    claude_live::tool_row,
    claude_messages::{
        api_error_item, assistant_outcome, interrupted, outcome_row, peer_message, prompt_text,
    },
    claude_tools::{is_result, is_use, result_row},
    claude_unsupported,
    live_state::HistoryRow,
    timeline::RecordedOutcome,
};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Default)]
pub(super) struct ClaudeChildren {
    tasks: HashMap<String, String>,
    streams: HashMap<String, ChildStream>,
    facts: HashMap<String, Facts>,
    /// Which child asked for a tool, by the call; a child's own child is announced under it.
    callers: HashMap<String, String>,
    /// Children whose final token count their call's result gave.
    counted: HashSet<String>,
}

/// What a child's row says under its task: its type or name, model, effort and tokens.
#[derive(Clone, Default, PartialEq)]
pub(super) struct Facts {
    pub title: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub tokens: Option<u64>,
}

impl Facts {
    /// The facts as English words and as parameters the Web says in its language.
    pub(super) fn patch(&self) -> Option<Value> {
        let mut words = Vec::new();
        let mut params = json!({});
        if let Some(title) = &self.title {
            params["title"] = json!(title);
            words.push(title.clone());
        }
        if let Some(model) = self.model.as_deref().map(model_label) {
            params["model"] = json!(model);
            words.push(model);
        }
        if let Some(effort) = &self.effort {
            params["effort"] = json!(effort);
            words.push(effort.clone());
        }
        if let Some(tokens) = self.tokens.filter(|tokens| *tokens > 0) {
            params["tokens"] = json!(tokens);
            words.push(format!("{tokens} tokens"));
        }
        (!words.is_empty()).then(|| {
            json!({"subtitle":words.join(" · "),
                "subtitleText":{"kind":"subagent.facts","params":params}})
        })
    }
}

/// "claude-sonnet-5-5-20260401" as Claude Code names it, "Sonnet 5.5"; another vendor's as it is.
fn model_label(id: &str) -> String {
    let name = super::claude_live::canonical_model(id);
    let Some((family, version)) = name
        .strip_prefix("claude-")
        .and_then(|name| name.split_once('-'))
    else {
        return id.into();
    };
    let versioned = version
        .split('-')
        .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()));
    let mut letters = family.chars();
    match letters.next() {
        Some(first) if versioned => format!(
            "{}{} {}",
            first.to_uppercase(),
            letters.as_str(),
            version.replace('-', ".")
        ),
        _ => id.into(),
    }
}

#[derive(Default)]
pub(super) struct Stream {
    message: Option<String>,
    /// The message whose text and thinking already arrived as deltas. Claude Code sends each
    /// content block of a message as its own `assistant` frame under the same id, so a block's
    /// place in a frame does not say which streamed block it is.
    streamed: Option<String>,
    tools: HashMap<String, Value>,
}

#[derive(Default)]
struct ChildStream {
    stream: Stream,
    turn: Option<String>,
    announced_prompt: bool,
    pending_failure: Option<HistoryRow>,
}

impl ClaudeChildren {
    pub(super) fn restore(&mut self, task: String, id: &str, facts: Facts, turn: Option<String>) {
        self.tasks.insert(task, id.to_owned());
        self.facts.insert(id.to_owned(), facts);
        self.streams.entry(id.to_owned()).or_default().turn = turn;
    }

    pub(super) fn announced_prompt(&mut self, child: &str) {
        self.streams
            .entry(child.into())
            .or_default()
            .announced_prompt = true;
    }

    pub(super) fn turn(&self, child: &str) -> Option<&str> {
        self.streams.get(child)?.turn.as_deref()
    }

    /// The child that asked for a tool, when one did.
    pub(super) fn caller(&self, call: &str) -> Option<&str> {
        self.callers.get(call).map(String::as_str)
    }

    /// Whether a task or call is a child's.
    pub(super) fn is_child(&self, task: &Value, call: Option<&str>) -> bool {
        task.as_str()
            .is_some_and(|task| self.tasks.contains_key(task))
            || call.is_some_and(|call| self.facts.contains_key(call))
    }

    /// The running task a child's row stands for.
    pub(super) fn task_of(&self, child: &str) -> Option<&str> {
        self.tasks
            .iter()
            .find(|(_, id)| *id == child)
            .map(|(task, _)| task.as_str())
    }

    /// A change of a child's task: the child, what changed, and the prompt that opens its
    /// conversation. `own` is the main conversation's stream, whose Agent call may name the child.
    pub(super) fn task(
        &mut self,
        frame: &Value,
        own: &Stream,
    ) -> Option<(String, Value, Option<Value>)> {
        let task = frame["task_id"].as_str()?;
        match frame["subtype"].as_str()? {
            "task_started" => {
                let is_agent = matches!(
                    frame["task_type"].as_str(),
                    Some("local_agent" | "local_workflow")
                ) || (frame["task_type"].is_null()
                    && frame["subagent_type"].is_string());
                // `skip_transcript` marks housekeeping the conversation does not show.
                if !is_agent || frame["skip_transcript"] == true {
                    return None;
                }
                let workflow = frame["task_type"] == "local_workflow";
                let tool = frame["tool_use_id"].as_str().unwrap_or(task);
                let id = self
                    .tasks
                    .entry(task.into())
                    .or_insert_with(|| tool.into())
                    .clone();
                let parent = self.callers.get(tool).cloned();
                let call = match &parent {
                    Some(parent) => self
                        .streams
                        .get(parent)
                        .and_then(|it| it.stream.tools.get(tool)),
                    None => own.tools.get(tool),
                };
                let named = call.and_then(|call| call["input"]["name"].as_str());
                let title = if workflow {
                    "Workflow"
                } else {
                    named
                        .or_else(|| frame["subagent_type"].as_str())
                        .unwrap_or("Agent")
                };
                let description = frame["description"].as_str();
                // A workflow's prompt is its source, not words anyone wrote to it.
                let prompt = if workflow {
                    description
                } else {
                    frame["prompt"].as_str()
                };
                let prompt = prompt
                    .filter(|value| !value.is_empty())
                    .map(|text| json!({"type":"user_message","text":text}));
                let facts = self.facts.entry(id.clone()).or_default();
                facts.title = Some(title.into());
                let mut patch = json!({"title":title,"description":description,
                    "status":"running","toolCallId":tool});
                extend(&mut patch, facts.patch());
                if let Some(parent) = parent {
                    patch["parentSubagentId"] = json!(parent);
                }
                Some((id, patch, prompt))
            }
            "task_updated" | "task_notification" => {
                let id = self.tasks.get(task)?.clone();
                let raw = frame["patch"]["status"]
                    .as_str()
                    .or_else(|| frame["status"].as_str())?;
                let status = match raw {
                    "pending" | "in_progress" | "running" | "paused" => "running",
                    "completed" | "succeeded" => "completed",
                    "failed" | "error" => "failed",
                    "killed" | "stopped" | "interrupted" | "cancelled" | "canceled" => "canceled",
                    _ => return None,
                };
                let mut update = json!({"status":status});
                extend(
                    &mut update,
                    self.spent(&id, &frame["usage"]["total_tokens"]),
                );
                Some((id, update, None))
            }
            "task_progress" => {
                let id = self.tasks.get(task)?.clone();
                let update = self.spent(&id, &frame["usage"]["total_tokens"])?;
                Some((id, update, None))
            }
            _ => None,
        }
    }

    fn change(&mut self, id: &str, change: impl FnOnce(&mut Facts)) -> Option<Value> {
        let facts = self.facts.entry(id.into()).or_default();
        let before = facts.clone();
        change(facts);
        if *facts == before {
            return None;
        }
        facts.patch()
    }

    fn spent(&mut self, id: &str, tokens: &Value) -> Option<Value> {
        // A late progress reading does not replace the finished child's total.
        let tokens = tokens.as_u64().filter(|_| !self.counted.contains(id))?;
        self.change(id, |facts| facts.tokens = Some(tokens))
    }

    /// The total an Agent call's result gives for its child, which Claude Code's terminal shows.
    pub(super) fn finished(&mut self, frame: &Value) -> Option<(String, Value)> {
        let total = frame["tool_use_result"]["totalTokens"]
            .as_u64()
            .filter(|total| *total > 0)?;
        let id = frame["message"]["content"]
            .as_array()?
            .iter()
            .find_map(|block| block["tool_use_id"].as_str())
            .filter(|id| self.facts.contains_key(*id))?
            .to_owned();
        self.counted.insert(id.clone());
        let patch = self.change(&id, |facts| facts.tokens = Some(total))?;
        Some((id, patch))
    }

    /// The effort a hook inside a child reports, the only place Claude Code says it.
    pub(super) fn effort(&mut self, input: &Value) -> Option<(String, Value)> {
        let id = self.tasks.get(input["agent_id"].as_str()?)?.clone();
        let level = input["effort"]["level"].as_str()?.to_owned();
        let patch = self.change(&id, |facts| facts.effort = Some(level))?;
        Some((id, patch))
    }

    /// The model a child's own reply names.
    pub(super) fn model(&mut self, child: &str, frame: &Value) -> Option<Value> {
        let model = frame["message"]["model"]
            .as_str()
            .filter(|model| frame["type"] == "assistant" && *model != "<synthetic>")?
            .to_owned();
        self.facts.contains_key(child).then_some(())?;
        self.change(child, |facts| facts.model = Some(model))
    }

    pub(super) fn frames(&mut self, child: &str, frame: &Value) -> Vec<HistoryRow> {
        let entry = self.streams.entry(child.into()).or_default();
        let mut rows = Vec::new();
        let outcome = assistant_outcome(frame);
        let notices = (frame["type"] == "user")
            .then(|| interrupted(&frame["message"]["content"]))
            .flatten();
        let stopped = outcome == Some(RecordedOutcome::Interrupted) || notices.is_some();
        let items = match frame["type"].as_str() {
            Some("stream_event") => {
                entry.pending_failure = None;
                entry.stream.partial(&frame["event"]).into_iter().collect()
            }
            Some("assistant") if outcome == Some(RecordedOutcome::Failed) => {
                entry.pending_failure = entry
                    .turn
                    .as_deref()
                    .map(|turn| outcome_row(frame, Some(turn), RecordedOutcome::Failed));
                api_error_item(frame).into_iter().collect()
            }
            Some("assistant") => {
                entry.pending_failure = None;
                for block in frame["message"]["content"].as_array().into_iter().flatten() {
                    if is_use(block)
                        && let Some(call) = block["id"].as_str()
                    {
                        self.callers.insert(call.into(), child.into());
                    }
                }
                entry.stream.assistant(&frame["message"])
            }
            Some("user") if user_prompt(frame) && frame["uuid"].is_string() => {
                let turn = frame["uuid"].as_str().expect("prompt UUID");
                if entry.turn.as_deref() == Some(turn) {
                    return rows;
                }
                rows.extend(entry.pending_failure.take());
                entry.turn = Some(turn.into());
                let mut items = entry.stream.user(frame);
                if !std::mem::take(&mut entry.announced_prompt) && items.is_empty() {
                    items.push(prompt_row(&frame["message"]["content"], Some(turn)));
                }
                items
            }
            Some("user") => notices.unwrap_or_else(|| entry.stream.user(frame)),
            _ => Vec::new(),
        };
        rows.extend(
            items
                .into_iter()
                .map(|item| child_row(item, entry.turn.as_deref())),
        );
        if stopped {
            entry.pending_failure = None;
            if let Some(turn) = entry.turn.as_deref() {
                rows.push(outcome_row(frame, Some(turn), RecordedOutcome::Interrupted));
            }
        }
        rows
    }

    pub(super) fn ended(&mut self, child: &str, status: &str) -> Vec<HistoryRow> {
        self.callers.retain(|_, caller| caller != child);
        let Some(mut child) = self.streams.remove(child) else {
            return Vec::new();
        };
        let disposition = if status == "failed" {
            "failed"
        } else {
            "canceled"
        };
        let mut rows = child
            .stream
            .end_tools(disposition)
            .into_iter()
            .map(|item| child_row(item, child.turn.as_deref()))
            .collect::<Vec<_>>();
        if status == "failed" {
            rows.extend(child.pending_failure);
        }
        rows
    }
}

fn child_row(item: Value, turn: Option<&str>) -> HistoryRow {
    HistoryRow {
        item,
        turn: turn.map(str::to_owned),
        message: None,
        time: None,
    }
}

fn extend(patch: &mut Value, more: Option<Value>) {
    if let (Some(patch), Some(Value::Object(more))) = (patch.as_object_mut(), more) {
        patch.extend(more);
    }
}

impl Stream {
    pub(super) fn end_tools(&mut self, status: &str) -> Vec<Value> {
        let mut tools = self.tools.drain().collect::<Vec<_>>();
        tools.sort_by(|left, right| left.0.cmp(&right.0));
        tools
            .into_iter()
            .map(|(_, tool)| tool_row(&tool, status, Value::Null, status == "failed"))
            .collect()
    }
    pub(super) fn partial(&mut self, frame: &Value) -> Option<Value> {
        match frame["type"].as_str()? {
            "message_start" => {
                self.message = frame["message"]["id"].as_str().map(str::to_owned);
                None
            }
            "content_block_delta" => {
                let id = self.message.as_ref()?;
                let delta = &frame["delta"];
                let item = match delta["type"].as_str()? {
                    "text_delta" => {
                        json!({"type":"assistant_message","messageId":id,"text":delta["text"].as_str()?})
                    }
                    "thinking_delta" => {
                        json!({"type":"reasoning","text":delta["thinking"].as_str()?})
                    }
                    _ => return None,
                };
                self.streamed = Some(id.clone());
                Some(item)
            }
            _ => None,
        }
    }

    pub(super) fn assistant(&mut self, message: &Value) -> Vec<Value> {
        let id = message["id"].as_str().unwrap_or("assistant");
        let streamed = self.streamed.as_deref() == Some(id);
        message["content"].as_array().into_iter().flatten().filter_map(|block| {
            match block["type"].as_str()? {
                "text" if !streamed => Some(json!({"type":"assistant_message","messageId":id,"text":block["text"].as_str()?})),
                "thinking" if !streamed => Some(json!({"type":"reasoning","text":block["thinking"].as_str()?})),
                _ if is_use(block) => {
                    self.tools.insert(block["id"].as_str()?.into(),block.clone());
                    Some(tool_row(block,"running",Value::Null,false))
                }
                // A tool the API runs is answered within the message that asked for it.
                _ if is_result(block) => self.result(block),
                "text" | "thinking" => None,
                _ => claude_unsupported::block(block),
            }
        }).collect()
    }

    fn user(&mut self, frame: &Value) -> Vec<Value> {
        let content = &frame["message"]["content"];
        let mut rows = peer_message(
            &frame["origin"],
            &prompt_text(content),
            frame["uuid"].as_str(),
        )
        .into_iter()
        .collect::<Vec<_>>();
        rows.extend(self.tool_results(content));
        rows
    }

    pub(super) fn tool_results(&mut self, content: &Value) -> Vec<Value> {
        content
            .as_array()
            .into_iter()
            .flatten()
            .filter(|block| is_result(block))
            .filter_map(|block| self.result(block))
            .collect()
    }

    fn result(&mut self, block: &Value) -> Option<Value> {
        let tool = self.tools.remove(block["tool_use_id"].as_str()?)?;
        Some(result_row(&tool, block))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn delta(kind: &str, field: &str, text: &str) -> Value {
        json!({"type":"content_block_delta","delta":{"type":kind,field:text}})
    }

    #[test]
    fn child_frames_attach_each_interruption_to_its_native_prompt() {
        let mut children = ClaudeChildren::default();
        children.announced_prompt("child");
        let stop = json!({"type":"user","uuid":"stop","message":{"content":[
            {"type":"text","text":"[Request interrupted by user for tool use]"}]}});
        let mut rows = Vec::new();
        for id in ["prompt-one", "prompt-two"] {
            rows.extend(children.frames(
                "child",
                &json!({"type":"user","uuid":id,
                "message":{"content":"Check the tests"}}),
            ));
            rows.extend(children.frames("child", &stop));
        }
        let outcomes = rows
            .iter()
            .filter(|row| row.item["type"] == "turn_outcome")
            .map(|row| (row.turn.as_deref(), row.item["outcome"].as_str()))
            .collect::<Vec<_>>();
        assert_eq!(
            outcomes,
            [
                (Some("prompt-one"), Some("interrupted")),
                (Some("prompt-two"), Some("interrupted")),
            ]
        );
        let prompts = rows
            .iter()
            .filter(|row| row.item["type"] == "user_message")
            .map(|row| row.turn.as_deref())
            .collect::<Vec<_>>();
        assert_eq!(prompts, [Some("prompt-two")]);
    }

    #[test]
    fn child_frames_hold_an_api_failure_until_the_child_ends() {
        let mut children = ClaudeChildren::default();
        let prompt = json!({"type":"user","uuid":"prompt","message":{"content":"Check the tests"}});
        let error = json!({"type":"assistant","uuid":"api-error","is_api_error_message":true,
            "message":{"content":[{"type":"text","text":"API error"}]}});
        for child in ["recovered", "failed"] {
            children.frames(child, &prompt);
            let shown = children.frames(child, &error);
            assert_eq!(shown.len(), 1);
            assert_eq!(shown[0].item["type"], "error");
        }
        children.frames(
            "recovered",
            &json!({"type":"assistant","message":{"id":"recovered",
            "content":[{"type":"text","text":"Recovered."}]}}),
        );
        assert!(children.ended("recovered", "completed").is_empty());
        let ending = children.ended("failed", "failed");
        assert_eq!(ending.len(), 1);
        assert_eq!(ending[0].turn.as_deref(), Some("prompt"));
        assert_eq!(ending[0].item["outcome"], "failed");
    }

    #[test]
    fn blocks_of_a_streamed_message_are_not_repeated_by_their_assistant_frames() {
        let mut stream = Stream::default();
        let mut rows = Vec::new();
        for event in [
            json!({"type":"message_start","message":{"id":"m1"}}),
            delta("thinking_delta", "thinking", "hm"),
            delta("text_delta", "text", "Hello"),
        ] {
            rows.extend(stream.partial(&event));
        }
        for content in [
            json!([{"type":"thinking","thinking":"hm"}]),
            json!([{"type":"text","text":"Hello"}]),
            json!([{"type":"tool_use","id":"t1","name":"Bash","input":{}}]),
        ] {
            rows.extend(stream.assistant(&json!({"id":"m1","content":content})));
        }
        let kinds = rows.iter().map(|row| row["type"].as_str().unwrap());
        assert_eq!(
            kinds.collect::<Vec<_>>(),
            ["reasoning", "assistant_message", "tool_call"],
            "{rows:?}"
        );
        let unstreamed =
            stream.assistant(&json!({"id":"m2","content":[{"type":"text","text":"Bye"}]}));
        assert_eq!(unstreamed[0]["text"], "Bye");
    }

    #[test]
    fn a_tool_the_api_runs_is_answered_in_its_own_message() {
        let mut stream = Stream::default();
        let asked = stream.assistant(&json!({"id":"m","content":[
            {"type":"server_tool_use","id":"s1","name":"web_search","input":{"query":"q"}}]}));
        assert_eq!(asked[0]["status"], "running");
        let answered = stream.assistant(&json!({"id":"m","content":[
            {"type":"web_search_tool_result","tool_use_id":"s1",
                "content":[{"type":"web_search_result","url":"https://e.x","title":"T"}]}]}));
        assert_eq!(answered[0]["status"], "completed");
        assert_eq!(answered[0]["detail"]["content"], "T - https://e.x");
        stream.assistant(&json!({"id":"m","content":[
            {"type":"server_tool_use","id":"s2","name":"web_search","input":{"query":"q"}}]}));
        let failed = stream.assistant(&json!({"id":"m","content":[
            {"type":"web_search_tool_result","tool_use_id":"s2",
                "content":{"type":"web_search_tool_result_error","error_code":"max_uses_exceeded"}}]}));
        assert_eq!(failed[0]["status"], "failed");
        let unknown = stream.assistant(&json!({"id":"m","content":[{"type":"new_block"}]}));
        assert_eq!(unknown[0]["kind"], "content/new_block");
    }

    #[test]
    fn a_childs_row_gathers_its_facts() {
        let mut children = ClaudeChildren::default();
        let mut own = Stream::default();
        own.assistant(
            &json!({"id":"m","content":[{"type":"tool_use","id":"call","name":"Agent",
            "input":{"name":"Scout"}}]}),
        );
        let (id, patch, _) = children
            .task(
                &json!({"subtype":"task_started","task_id":"t","tool_use_id":"call",
                    "task_type":"local_agent","subagent_type":"Explore","description":"look"}),
                &own,
            )
            .unwrap();
        assert_eq!((id.as_str(), &patch["title"]), ("call", &json!("Scout")));
        children.model(
            "call",
            &json!({"type":"assistant","message":{"model":"claude-sonnet-5-5-20260401"}}),
        );
        children.effort(&json!({"agent_id":"t","effort":{"level":"xhigh"}}));
        children.task(
            &json!({"subtype":"task_progress","task_id":"t","usage":{"total_tokens":1_300}}),
            &own,
        );
        let (_, total) = children
            .finished(&json!({"tool_use_result":{"totalTokens":1_234},
                "message":{"content":[{"type":"tool_result","tool_use_id":"call"}]}}))
            .unwrap();
        assert_eq!(
            total["subtitleText"],
            json!({"kind":"subagent.facts","params":{"title":"Scout","model":"Sonnet 5.5",
                "effort":"xhigh","tokens":1_234}})
        );
        let late = json!({"subtype":"task_progress","task_id":"t","usage":{"total_tokens":1_300}});
        assert!(children.task(&late, &own).is_none());
        assert_eq!(children.task_of("call"), Some("t"));
        let killed = json!({"subtype":"task_updated","task_id":"t","patch":{"status":"killed"}});
        assert_eq!(
            children.task(&killed, &own).unwrap().1["status"],
            "canceled"
        );
    }

    #[test]
    fn a_childs_own_child_is_announced_under_it_and_housekeeping_is_not() {
        let mut children = ClaudeChildren::default();
        children.frames(
            "outer",
            &json!({"type":"assistant","message":{"id":"m","content":[
                {"type":"tool_use","id":"inner","name":"Agent","input":{}}]}}),
        );
        let own = Stream::default();
        let mut started = json!({"subtype":"task_started","task_id":"t","tool_use_id":"inner",
            "task_type":"local_agent"});
        let (_, patch, _) = children.task(&started, &own).unwrap();
        assert_eq!(patch["parentSubagentId"], "outer");
        started["skip_transcript"] = json!(true);
        assert!(children.task(&started, &own).is_none());
    }

    #[test]
    fn a_model_is_named_as_claude_code_names_it() {
        assert_eq!(model_label("claude-opus-5-5"), "Opus 5.5");
        assert_eq!(model_label("claude-opus-5[1m]"), "Opus 5");
        assert_eq!(model_label("vendor/model"), "vendor/model");
    }
}
