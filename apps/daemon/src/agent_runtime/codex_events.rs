//! Convert app-server messages into Stoa's conversation events.
use super::{codex_questions, timeline::RecordedOutcome};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Default)]
pub(super) struct CodexEvents {
    streamed: HashSet<(String, String)>,
    commands: HashMap<(String, String), (Value, String)>,
}

impl CodexEvents {
    pub(super) fn receive(&mut self, frame: &Value, thread: &str) -> Option<Value> {
        let payload = &frame["params"];
        if payload["threadId"] != thread {
            return None;
        }
        let turn = payload["turnId"]
            .as_str()
            .or_else(|| payload["turn"]["id"].as_str());
        let mut event = match frame["method"].as_str()? {
            "turn/started" => json!({"type":"turn_started"}),
            "turn/completed" => {
                let turn = &payload["turn"];
                let turn_id = turn["id"].as_str().unwrap_or_default();
                self.streamed.retain(|(id, _)| id != turn_id);
                self.commands.retain(|(id, _), _| id != turn_id);
                match (recorded_outcome(turn), turn["status"].as_str()?) {
                    (Some(RecordedOutcome::Interrupted), _) => {
                        json!({"type":"turn_canceled","reason":"user"})
                    }
                    (Some(RecordedOutcome::Failed), _) => {
                        json!({"type":"turn_failed","error":turn_error(turn)})
                    }
                    (None, "completed") => json!({"type":"turn_completed"}),
                    _ => return None,
                }
            }
            "item/agentMessage/delta" => {
                let message = payload["itemId"].as_str()?;
                if let Some(turn) = turn {
                    self.streamed.insert((turn.into(), message.into()));
                }
                timeline(
                    json!({"type":"assistant_message","text":payload["delta"].as_str()?, "messageId":message}),
                )
            }
            "item/reasoning/summaryTextDelta" => {
                let message = payload["itemId"].as_str()?;
                if let Some(turn) = turn {
                    self.streamed.insert((turn.into(), message.into()));
                }
                timeline(json!({"type":"reasoning","text":payload["delta"].as_str()?}))
            }
            "item/started" | "item/completed" => {
                let mut item = payload["item"].clone();
                if (item["type"] == "agentMessage" || item["type"] == "reasoning")
                    && !codex_questions::is_question(&item)
                    && item["id"].as_str().zip(turn).is_some_and(|(id, turn)| {
                        self.streamed.contains(&(turn.to_owned(), id.to_owned()))
                    })
                {
                    return None;
                }
                let started = frame["method"] == "item/started";
                if started && matches!(item["type"].as_str(), Some("agentMessage" | "reasoning")) {
                    return None;
                }
                if item["type"] == "commandExecution"
                    && let Some((turn, id)) = turn.zip(item["id"].as_str())
                {
                    let key = (turn.to_owned(), id.to_owned());
                    if started {
                        self.commands.insert(key, (item.clone(), String::new()));
                    } else if let Some((_, output)) = self.commands.remove(&key)
                        && !output.is_empty()
                        && item["aggregatedOutput"].as_str().is_none_or(str::is_empty)
                    {
                        item["aggregatedOutput"] = json!(output);
                    }
                }
                timeline(project_item(&item, started)?)
            }
            "item/commandExecution/outputDelta" => {
                let key = (turn?.to_owned(), payload["itemId"].as_str()?.to_owned());
                let (item, output) = self.commands.get_mut(&key)?;
                let delta = payload["delta"].as_str()?;
                const PREVIEW_LIMIT: usize = 128 * 1024;
                output.push_str(delta);
                if output.len() > PREVIEW_LIMIT {
                    let cut = output.ceil_char_boundary(output.len() - PREVIEW_LIMIT);
                    output.drain(..cut);
                }
                let mut projected = project_item(item, true)?;
                projected["detail"]["output"] = json!(output);
                timeline(projected)
            }
            "turn/plan/updated" => {
                let items=payload["plan"].as_array()?.iter().enumerate().filter_map(|(index,entry)| {
                    let text=entry["step"].as_str()?;
                    let status=match entry["status"].as_str() {
                        Some("completed")=>"completed",
                        Some("inProgress"|"in_progress")=>"in_progress",
                        _=>"pending",
                    };
                    Some(json!({"id":index.to_string(),"text":text,"status":status,"completed":status=="completed"}))
                }).collect::<Vec<_>>();
                timeline(json!({"type":"todo","items":items}))
            }
            "hook/completed" => timeline(hook_notice(&payload["run"])?),
            "item/autoApprovalReview/completed" => timeline(auto_review_notice(payload)?),
            // Codex's terminal ends the turn a goal's budget stopped with this line.
            "thread/goal/updated"
                if turn.is_some() && payload["goal"]["status"] == "budgetLimited" =>
            {
                timeline(notice(
                    "error",
                    "Goal budget reached - the turn was stopped.".into(),
                    json!({"kind":"codex.goalBudgetReached"}),
                ))
            }
            "thread/tokenUsage/updated" => {
                let usage = &payload["tokenUsage"]["last"];
                let mut event = json!({"type":"usage","usage":{
                    "inputTokens":usage["inputTokens"],"outputTokens":usage["outputTokens"],
                    "cachedInputTokens":usage["cachedInputTokens"],
                }});
                if let Some(tokens) = usage["totalTokens"].as_u64() {
                    event["usage"]["contextWindowUsedTokens"] = json!(tokens);
                }
                if let Some(max) = payload["tokenUsage"]["modelContextWindow"].as_u64() {
                    event["usage"]["contextWindowMaxTokens"] = json!(max);
                }
                event
            }
            _ => return None,
        };
        if let Some(turn) = turn {
            event["turnId"] = json!(turn);
        }
        Some(event)
    }
}

/// The app-server exposes the same Turn in its completion and rollout-backed history.
pub(super) fn recorded_outcome(turn: &Value) -> Option<RecordedOutcome> {
    match turn["status"].as_str()? {
        "interrupted" => Some(RecordedOutcome::Interrupted),
        "failed" => Some(RecordedOutcome::Failed),
        _ => None,
    }
}

pub(super) fn turn_error(turn: &Value) -> &str {
    turn["error"]["message"]
        .as_str()
        .unwrap_or("Codex turn failed")
}

fn timeline(item: Value) -> Value {
    json!({"type":"timeline","item":item})
}

fn notice(level: &str, message: String, text: Value) -> Value {
    json!({"type":"notification","level":level,"message":message,"messageText":text})
}

/// A finished hook as Codex's terminal keeps it: nothing for a quiet success, otherwise its
/// outcome (a success with a system message is that message) and what the hook printed.
fn hook_notice(run: &Value) -> Option<Value> {
    let status = run["status"].as_str()?;
    let entries = run["entries"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    if status == "completed" && entries.iter().all(|entry| entry["kind"] == "context") {
        return None;
    }
    let system = entries
        .iter()
        .find(|entry| entry["kind"] == "warning")
        .and_then(|entry| entry["text"].as_str());
    let printed = entries
        .iter()
        .filter(|entry| !matches!(entry["kind"].as_str(), Some("warning" | "context")))
        .filter_map(|entry| entry["text"].as_str());
    let (kind, heading, level) = match (status, system) {
        ("completed", Some(_)) => ("message", "Hook · ", "info"),
        ("completed", None) => ("completed", "Hook completed\n", "info"),
        ("blocked", _) => ("blocked", "Blocked by hook\n", "warning"),
        ("stopped", _) => ("stopped", "Hook stopped\n", "warning"),
        _ => ("failed", "Hook failed\n", "error"),
    };
    let detail = system
        .into_iter()
        .chain(printed)
        .map(str::trim_end)
        .collect::<Vec<_>>()
        .join("\n");
    let message = format!("{heading}{detail}").trim_end().to_owned();
    Some(notice(
        level,
        message,
        json!({"kind":"codex.hook","params":{"outcome":kind,"detail":detail}}),
    ))
}

/// What Codex's terminal says when its automatic approval review denied an action or ran out of
/// time; an approval or an aborted review says nothing.
fn auto_review_notice(payload: &Value) -> Option<Value> {
    let action = &payload["action"];
    let subject = match action["type"].as_str()? {
        "command" => action["command"].as_str()?.to_owned(),
        "execve" => {
            let argv = action["argv"].as_array()?.iter().filter_map(Value::as_str);
            argv.collect::<Vec<_>>().join(" ")
        }
        "applyPatch" => {
            let files = action["files"].as_array()?.iter().filter_map(Value::as_str);
            files.collect::<Vec<_>>().join(", ")
        }
        "mcpToolCall" => format!(
            "{}.{}",
            action["server"].as_str()?,
            action["toolName"].as_str()?
        ),
        "networkAccess" => action["target"].as_str()?.to_owned(),
        "requestPermissions" => action["reason"].as_str().unwrap_or_default().to_owned(),
        "writeStdin" => action["stdin"].as_str().unwrap_or_default().to_owned(),
        _ => return None,
    };
    let what = match action["type"].as_str()? {
        "command" | "execve" => "run",
        "applyPatch" => "apply a patch touching",
        "mcpToolCall" => "call MCP tool",
        "networkAccess" => "access",
        "requestPermissions" => "request permissions:",
        _ => "write to a running command:",
    };
    let (message, kind) = match payload["review"]["status"].as_str()? {
        "denied" => (
            format!("Request denied for codex to {what} {subject}"),
            "denied",
        ),
        "timedOut" => (
            format!("Review timed out before codex could {what} {subject}"),
            "timedOut",
        ),
        _ => return None,
    };
    Some(notice(
        "warning",
        message.trim_end().to_owned(),
        json!({"kind":format!("codex.autoReview.{kind}"),"params":{"subject":subject}}),
    ))
}

pub(super) fn turn_status(frame: &Value, thread: &str, previous: bool) -> Option<Value> {
    let params = &frame["params"];
    if params["threadId"].as_str().is_some_and(|id| id != thread) {
        return None;
    }
    let status = if frame["method"] == "error" && params["willRetry"] == true {
        params["error"]["message"]
            .as_str()
            .map(str::trim)
            .filter(|message| !message.is_empty())
            .map(|message| {
                let detail = params["error"]["additionalDetails"]
                    .as_str()
                    .map(str::trim_start)
                    .and_then(|detail| {
                        let mut chars = detail.chars();
                        Some(
                            chars
                                .next()?
                                .to_uppercase()
                                .chain(chars)
                                .collect::<String>(),
                        )
                    });
                json!({"message":message,"detail":detail})
            })
    } else {
        None
    };
    (previous || status.is_some()).then(|| json!({"type":"turn_status","status":status}))
}

pub(super) fn project_item(item: &Value, started: bool) -> Option<Value> {
    let kind = item["type"].as_str()?;
    let id = item["id"].as_str()?;
    match kind {
        "userMessage" => {
            let content = item["content"].as_array()?;
            let text = content
                .iter()
                .filter(|part| part["type"] == "text")
                .filter_map(|part| part["text"].as_str())
                .collect::<Vec<_>>()
                .join("");
            let images = content
                .iter()
                .filter_map(|part| match part["type"].as_str()? {
                    "image" => {
                        let url = part["url"].as_str()?;
                        let mime = url.strip_prefix("data:")?.split_once(";base64,")?.0;
                        mime.starts_with("image/").then(|| json!({"mimeType":mime}))
                    }
                    "localImage" | "local_image" => {
                        let path = part["path"].as_str()?;
                        let mime = match std::path::Path::new(path)
                            .extension()?
                            .to_str()?
                            .to_ascii_lowercase()
                            .as_str()
                        {
                            "jpg" | "jpeg" => "image/jpeg",
                            "gif" => "image/gif",
                            "webp" => "image/webp",
                            "tif" | "tiff" => "image/tiff",
                            _ => "image/png",
                        };
                        Some(json!({"mimeType":mime}))
                    }
                    _ => None,
                })
                .collect::<Vec<_>>();
            let text = codex_questions::decode(&text)
                .map(|answers| codex_questions::display(&answers))
                .unwrap_or(text);
            let mut item = json!({"type":"user_message","text":text,"messageId":id});
            if !images.is_empty() {
                item["images"] = json!(images);
            }
            Some(item)
        }
        "agentMessage" if codex_questions::is_question(item) => Some(tool_item(
            id,
            codex_questions::NAME,
            json!({"type":"plain_text","text":item["text"].as_str()?,"icon":"brain"}),
            started,
            item,
        )),
        "agentMessage" => {
            Some(json!({"type":"assistant_message","text":item["text"].as_str()?, "messageId":id}))
        }
        "reasoning" => {
            let text = ["summary", "content"].into_iter().find_map(|field| {
                let text = item[field]
                    .as_array()?
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>();
                (!text.is_empty()).then(|| text.join("\n"))
            })?;
            Some(json!({"type":"reasoning","text":text}))
        }
        "contextCompaction" => Some(
            json!({"type":"compaction","status": if started { "loading" } else { "completed" }}),
        ),
        "plan" => Some(tool_item(
            id,
            "plan",
            json!({"type":"plan","text":item["text"].as_str()?}),
            started,
            item,
        )),
        "commandExecution" => Some(tool_item(
            id,
            "CodexBash",
            shell_detail(item),
            started,
            item,
        )),
        // Codex's terminal draws what else an agent did as a line naming it: "Interacted with
        // `/root`" in a subagent that wrote to its parent, "Completed `/root/worker`" in the parent.
        "subAgentActivity" if item["kind"] != "started" => {
            let (verb, said) = match item["kind"].as_str()? {
                "interacted" => ("interacted", "Interacted with"),
                "interrupted" => ("interrupted", "Interrupted"),
                "completed" => ("completed", "Completed"),
                _ => return unsupported(kind, item),
            };
            if started {
                return None;
            }
            let agent = item["agentPath"].as_str()?;
            let mut line = notice(
                "info",
                format!("{said} `{agent}`"),
                json!({"kind":format!("codex.subagentActivity.{verb}"),"params":{"agent":agent}}),
            );
            line["markdown"] = json!(true);
            Some(line)
        }
        "collabAgentToolCall" | "subAgentActivity" => {
            let child = item["agentThreadId"]
                .as_str()
                .or_else(|| item["receiverThreadIds"][0].as_str());
            let mut detail = json!({"type":"sub_agent"});
            if let Some(child) = child {
                detail["childSessionId"] = json!(child);
            }
            if let Some(description) = item["prompt"].as_str().or(item["agentPath"].as_str()) {
                detail["description"] = json!(description);
            }
            Some(tool_item(
                id,
                item["tool"].as_str().unwrap_or("subagent"),
                detail,
                started,
                item,
            ))
        }
        "fileChange" => Some(tool_item(
            id,
            "apply_patch",
            patch_detail(&item["changes"]),
            started,
            item,
        )),
        "mcpToolCall" => {
            // Codex's terminal calls it `server.tool` and reads its result as text.
            let name = match (item["server"].as_str(), item["tool"].as_str()) {
                (Some(server), Some(tool)) => format!("{server}.{tool}"),
                (_, tool) => tool.unwrap_or(kind).to_owned(),
            };
            Some(tool_item(id, &name, mcp_detail(item), started, item))
        }
        "dynamicToolCall" => Some(tool_item(
            id,
            item["tool"].as_str().unwrap_or(kind),
            json!({
                "type":"unknown","input":item["arguments"],"output":item["result"],
            }),
            started,
            item,
        )),
        "webSearch" => {
            // What Codex's terminal names after "Searched", "Opened page" or "Searched for".
            let action = &item["action"];
            let given = |field: &str| action[field].as_str().filter(|text| !text.is_empty());
            let named = match action["type"].as_str() {
                Some("search") => given("query").map(str::to_owned).or_else(|| {
                    let queries = action["queries"].as_array()?;
                    let queries = queries.iter().filter_map(Value::as_str);
                    Some(queries.collect::<Vec<_>>().join(", "))
                }),
                Some("openPage") => given("url").map(str::to_owned),
                Some("findInPage") => match (given("pattern"), given("url")) {
                    (Some(pattern), Some(url)) => Some(format!("'{pattern}' in {url}")),
                    (Some(pattern), None) => Some(format!("'{pattern}'")),
                    (None, url) => url.map(str::to_owned),
                },
                _ => None,
            }
            .filter(|named| !named.is_empty());
            let detail = match (action["type"].as_str(), named) {
                (Some("openPage"), Some(url)) => json!({"type":"fetch","url":url}),
                (_, named) => {
                    let query = named
                        .as_deref()
                        .or(item["query"].as_str())
                        .unwrap_or_default();
                    json!({"type":"search","toolName":"web_search","query":query})
                }
            };
            Some(tool_item(id, "web_search", detail, started, item))
        }
        "imageView" => Some(tool_item(
            id,
            "view_image",
            json!({"type":"read","filePath":item["path"].as_str()?}),
            started,
            item,
        )),
        "imageGeneration" => {
            // Codex owns the original file. Keep its location without repeating the encoded
            // image in the conversation's live events and history.
            let path = item["savedPath"]
                .as_str()
                .filter(|path| !started && std::path::Path::new(path).is_absolute());
            Some(tool_item(
                id,
                "image_gen",
                json!({"type":"image_generation","path":path}),
                started,
                item,
            ))
        }
        // Codex's terminal draws neither a sleep nor the prompt a hook gave the model.
        "sleep" | "hookPrompt" => None,
        "enteredReviewMode" => Some(notice(
            "info",
            format!(
                ">> Code review started: {} <<",
                item["review"].as_str().unwrap_or_default()
            ),
            json!({"kind":"codex.reviewStarted","params":{"review":item["review"]}}),
        )),
        // The review itself follows as the agent's message.
        "exitedReviewMode" => Some(notice(
            "info",
            "<< Code review finished >>".into(),
            json!({"kind":"codex.reviewFinished"}),
        )),
        _ => unsupported(kind, item),
    }
}

/// An MCP call's arguments and result: the result's text, its images apart to be drawn, and
/// for audio and resources the words Codex's terminal puts in their place.
fn mcp_detail(item: &Value) -> Value {
    let mut images = Vec::new();
    let blocks = item["result"]["content"].as_array().map(Vec::as_slice);
    let texts = blocks
        .unwrap_or_default()
        .iter()
        .filter_map(|block| match block["type"].as_str() {
            Some("text") => block["text"].as_str().map(str::to_owned),
            Some("image") => {
                let data = block["data"].as_str()?;
                let mime = block["mimeType"]
                    .as_str()
                    .filter(|mime| mime.starts_with("image/"));
                images.push(json!({"mimeType":mime.unwrap_or("image/png"),"data":data}));
                None
            }
            Some("audio") => Some("<audio content>".into()),
            Some("resource") => Some(block["resource"]["uri"].as_str().map_or_else(
                || "<unknown embedded resource>".into(),
                |uri| format!("embedded resource: {uri}"),
            )),
            Some("resource_link") if block["uri"].is_string() => Some(format!(
                "link: {}",
                block["uri"].as_str().unwrap_or_default()
            )),
            _ => Some(block.to_string()),
        })
        .collect::<Vec<_>>();
    let output = if blocks.is_some_and(|blocks| !blocks.is_empty()) {
        (!texts.is_empty()).then(|| json!(texts.join("\n")))
    } else {
        item["result"]
            .get("structuredContent")
            .filter(|content| !content.is_null())
            .cloned()
    };
    let mut detail = json!({"type":"unknown","input":item["arguments"],"output":output});
    if !images.is_empty() {
        detail["images"] = json!(images);
    }
    detail
}

pub(super) fn shell_detail(item: &Value) -> Value {
    let Some(command) = item["command"].as_str() else {
        return json!({"type":"unknown","input":{"command":null,"cwd":item["cwd"]},"output":null});
    };
    let command = command.trim();
    let bare = command.strip_prefix("/bin/").unwrap_or(command);
    let mut command = bare.splitn(3, char::is_whitespace);
    let exe = command.next().unwrap_or_default();
    let flag = command.next().unwrap_or_default();
    let body = command.next().unwrap_or_default().trim();
    let unfolded =
        if matches!(exe, "sh" | "bash" | "zsh") && matches!(flag, "-c" | "-lc") && !body.is_empty()
        {
            body.strip_prefix('\'')
                .and_then(|body| body.strip_suffix('\''))
                .or_else(|| {
                    body.strip_prefix('"')
                        .and_then(|body| body.strip_suffix('"'))
                })
                .unwrap_or(body)
        } else {
            item["command"].as_str().unwrap_or_default()
        };
    let mut detail = json!({"type":"shell","command":unfolded});
    for (wire, presentation) in [
        ("cwd", "cwd"),
        ("aggregatedOutput", "output"),
        ("exitCode", "exitCode"),
    ] {
        if let Some(value) = item.get(wire).filter(|value| !value.is_null()) {
            detail[presentation] = value.clone();
        }
    }
    detail
}

pub(super) fn patch_detail(changes: &Value) -> Value {
    // Codex sends a hunk-only diff for an update, with `Moved to: …` after it for a rename,
    // and the whole file for an added or deleted one.
    let files = changes
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|file| {
            let path = file["path"].as_str()?;
            let content = file["diff"].as_str().unwrap_or_default();
            let lines = || content.strip_suffix('\n').unwrap_or(content).split('\n');
            let (patch, destination) = match file["kind"]["type"].as_str() {
                Some(kind @ ("add" | "delete")) if !content.is_empty() => {
                    let (sign, header) = if kind == "add" {
                        ('+', format!("@@ -0,0 +1,{} @@", lines().count()))
                    } else {
                        ('-', format!("@@ -1,{} +0,0 @@", lines().count()))
                    };
                    let body = lines().map(|line| format!("{sign}{line}\n"));
                    (
                        std::iter::once(format!("{header}\n")).chain(body).collect(),
                        None,
                    )
                }
                Some("add" | "delete") => (String::new(), None),
                _ => match file["kind"]["move_path"].as_str() {
                    Some(destination) => (
                        content
                            .strip_suffix(&format!("\n\nMoved to: {destination}"))
                            .unwrap_or(content)
                            .to_owned(),
                        Some(destination),
                    ),
                    None => (content.to_owned(), None),
                },
            };
            Some((path, destination, patch))
        })
        .collect::<Vec<_>>();
    let Some((file, ..)) = files.first() else {
        return json!({"type":"unknown","input":changes,"output":null});
    };
    let mut detail = json!({"type":"edit","filePath":file});
    let several = files.len() > 1;
    let combined = files
        .iter()
        .filter(|(_, destination, patch)| destination.is_some() || !patch.trim().is_empty())
        .map(|(path, destination, patch)| {
            let mut text = String::new();
            if several || destination.is_some() {
                let target = destination.unwrap_or(path);
                text.push_str(&format!("diff --git a/{path} b/{target}\n"));
            }
            if let Some(destination) = destination {
                text.push_str(&format!("rename from {path}\nrename to {destination}\n"));
            }
            text.push_str(patch);
            if !text.ends_with('\n') {
                text.push('\n');
            }
            text
        })
        .collect::<String>();
    if !combined.is_empty() {
        detail["unifiedDiff"] = json!(combined);
    }
    detail
}

fn tool_item(id: &str, name: &str, detail: Value, started: bool, native: &Value) -> Value {
    let status = if started {
        "running"
    } else {
        match native["status"].as_str() {
            Some("failed") => "failed",
            Some("declined" | "interrupted" | "canceled") => "canceled",
            _ => "completed",
        }
    };
    let error = if status == "failed" {
        native
            .get("error")
            .filter(|error| !error.is_null())
            .or_else(|| {
                (native["type"] == "imageGeneration")
                    .then_some(&native["failure"])
                    .filter(|failure| !failure.is_null())
            })
            .cloned()
            .unwrap_or(json!("Codex tool failed"))
    } else {
        Value::Null
    };
    json!({"type":"tool_call","callId":id,"name":name,"status":status,"detail":detail,"error":error})
}

fn unsupported(kind: &str, native: &Value) -> Option<Value> {
    // Keep unknown provider output visible without allowing it to dominate a page.
    let raw = serde_json::to_string(native).ok()?;
    let end = raw.floor_char_boundary(raw.len().min(8192));
    Some(
        json!({"type":"unsupported","kind":kind,"provider":"codex","raw":&raw[..end],"truncated":end < raw.len()}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_view_reports_the_file_read_live_and_in_history() {
        let path = "screenshots/화면 1.png";
        let native = json!({"type":"imageView","id":"view-1","path":path});
        let mut stream = CodexEvents::default();
        for (method, status) in [("item/started", "running"), ("item/completed", "completed")] {
            let frame = json!({"method":method,"params":{"threadId":"thread","turnId":"turn","item":native}});
            let event = stream.receive(&frame, "thread").unwrap();
            let expected = json!({
                "type":"tool_call","callId":"view-1","name":"view_image","status":status,
                "detail":{"type":"read","filePath":path},"error":null
            });
            assert_eq!(event["item"], expected);
            if status == "completed" {
                assert_eq!(project_item(&native, false), Some(expected));
            }
        }
    }

    #[test]
    fn image_generation_uses_the_same_call_and_codex_file_live_and_in_history() {
        let path = std::env::temp_dir().join("generated image.png");
        let mut native = json!({"type":"imageGeneration","id":"exec-image","status":"inProgress","savedPath":null});
        let frame = |method, item: &Value| json!({"method":method,"params":{"threadId":"thread","turnId":"turn","item":item}});
        let mut stream = CodexEvents::default();
        let started = stream
            .receive(&frame("item/started", &native), "thread")
            .unwrap();
        assert_eq!(started["item"]["callId"], "exec-image");
        assert_eq!(started["item"]["status"], "running");
        assert_eq!(
            started["item"]["detail"],
            json!({"type":"image_generation","path":null})
        );

        native["status"] = json!("completed");
        native["savedPath"] = json!(path);
        native["result"] = json!("large-provider-image");
        let finished = stream
            .receive(&frame("item/completed", &native), "thread")
            .unwrap();
        assert_eq!(
            finished,
            json!({"type":"timeline","turnId":"turn","item":{
                "type":"tool_call","name":"image_gen","callId":"exec-image","status":"completed",
                "detail":{"type":"image_generation","path":path},"error":null
            }})
        );
        assert_eq!(project_item(&native, false).unwrap(), finished["item"]);
    }

    #[test]
    fn image_generation_preserves_failure_and_does_not_open_a_relative_path() {
        let failure = json!({"type":"usageLimitExceeded","limitId":"image_generation"});
        let native = json!({
            "type":"imageGeneration","id":"exec-image","status":"failed",
            "failure":failure,"savedPath":"relative.png"
        });
        let failed = project_item(&native, false).unwrap();
        assert_eq!(failed["status"], "failed");
        assert_eq!(failed["error"], failure);
        assert!(failed["detail"]["path"].is_null());
    }

    #[test]
    fn history_preserves_async_questions_as_questions_and_displays_plain_replies() {
        let question = json!({"type":"agentMessage","id":"ask","text":"Which option?\n- First","phase":"final_answer","delivery":"async","questions":[{"title":"Which option?","options":["First"]}]});
        let item = project_item(&question, false).unwrap();
        assert_eq!(item["type"], "tool_call");
        assert_eq!(item["name"], codex_questions::NAME);
        assert_eq!(item["detail"]["text"], "Which option?\n- First");
        let questions = codex_questions::QuestionSet::read("turn", &question).unwrap();
        let (wire, _) = questions
            .reply(&json!({"behavior":"allow","updatedInput":{"answers":{"1":"free text"}}}))
            .unwrap()
            .unwrap();
        let reply =
            json!({"type":"userMessage","id":"reply","content":[{"type":"text","text":wire}]});
        assert_eq!(
            project_item(&reply, false).unwrap()["text"],
            "Which option?\nfree text"
        );
        assert_eq!(project_item(&json!({"type":"agentMessage","id":"message","text":"Just a message","delivery":"async"}), false).unwrap()["type"], "assistant_message");
    }

    #[test]
    fn file_changes_draw_added_deleted_and_renamed_files_as_patches() {
        let add = json!([{"path":"notes.md","kind":{"type":"add"},"diff":"- item\n+ other\n"}]);
        assert_eq!(
            patch_detail(&add),
            json!({"type":"edit","filePath":"notes.md","unifiedDiff":"@@ -0,0 +1,2 @@\n+- item\n++ other\n"})
        );
        let delete = json!([{"path":"gone.txt","kind":{"type":"delete"},"diff":"bye"}]);
        assert_eq!(
            patch_detail(&delete)["unifiedDiff"],
            "@@ -1,1 +0,0 @@\n-bye\n"
        );
        let rename = json!([{
            "path":"old.rs","kind":{"type":"update","move_path":"new.rs"},
            "diff":"@@ -1 +1 @@\n-a\n+b\n\n\nMoved to: new.rs"
        }]);
        assert_eq!(
            patch_detail(&rename)["unifiedDiff"],
            "diff --git a/old.rs b/new.rs\nrename from old.rs\nrename to new.rs\n@@ -1 +1 @@\n-a\n+b\n"
        );
        let several = json!([
            {"path":"a.txt","kind":{"type":"update","move_path":null},"diff":"@@ -1 +1 @@\n-a\n+b\n"},
            {"path":"b.txt","kind":{"type":"add"},"diff":"new\n"}
        ]);
        assert_eq!(
            patch_detail(&several)["unifiedDiff"],
            "diff --git a/a.txt b/a.txt\n@@ -1 +1 @@\n-a\n+b\ndiff --git a/b.txt b/b.txt\n@@ -0,0 +1,1 @@\n+new\n"
        );
    }

    #[test]
    fn items_and_notices_follow_what_codexs_terminal_draws() {
        assert!(
            project_item(&json!({"type":"sleep","id":"nap","durationMs":500}), false).is_none()
        );
        let hook_prompt =
            json!({"type":"hookPrompt","id":"h","fragments":[{"text":"x","hookRunId":"r"}]});
        assert!(project_item(&hook_prompt, false).is_none());
        let entered = json!({"type":"enteredReviewMode","id":"r1","review":"current changes"});
        assert_eq!(
            project_item(&entered, false).unwrap()["message"],
            ">> Code review started: current changes <<"
        );
        let exited = json!({"type":"exitedReviewMode","id":"r2","review":"Looks fine"});
        assert_eq!(
            project_item(&exited, false).unwrap()["messageText"]["kind"],
            "codex.reviewFinished"
        );

        let mut stream = CodexEvents::default();
        let mut receive = |method: &str, params: Value| {
            let mut params = params;
            params["threadId"] = json!("thread");
            stream
                .receive(&json!({"method":method,"params":params}), "thread")
                .map(|event| event["item"].clone())
        };
        let hook = |status: &str, entries: Value| json!({"turnId":"turn","run":{"status":status,"entries":entries}});
        let context = json!([{"kind":"context","text":"added"}]);
        assert!(receive("hook/completed", hook("completed", context)).is_none());
        let failed = receive(
            "hook/completed",
            hook("failed", json!([{"kind":"error","text":"exit 2\n"}])),
        )
        .unwrap();
        assert_eq!(failed["level"], "error");
        assert_eq!(failed["message"], "Hook failed\nexit 2");
        let said = receive(
            "hook/completed",
            hook(
                "completed",
                json!([{"kind":"warning","text":"Run the tests"}]),
            ),
        )
        .unwrap();
        assert_eq!(said["message"], "Hook · Run the tests");

        let review = |status: &str| {
            json!({"turnId":"turn","review":{"status":status},
                "action":{"type":"command","command":"rm -rf build","cwd":"/tmp"}})
        };
        assert!(receive("item/autoApprovalReview/completed", review("approved")).is_none());
        assert_eq!(
            receive("item/autoApprovalReview/completed", review("denied")).unwrap()["message"],
            "Request denied for codex to run rm -rf build"
        );
        let budget = json!({"turnId":"turn","goal":{"status":"budgetLimited"}});
        assert_eq!(
            receive("thread/goal/updated", budget).unwrap()["message"],
            "Goal budget reached - the turn was stopped."
        );
        let active = json!({"turnId":"turn","goal":{"status":"active"}});
        assert!(receive("thread/goal/updated", active).is_none());
    }

    #[test]
    fn subagent_activity_is_a_card_when_started_and_a_line_after() {
        let activity = |kind: &str, path: &str| {
            json!({"type":"subAgentActivity","id":format!("a-{kind}"),"kind":kind,
                "agentThreadId":"child","agentPath":path})
        };
        let started = project_item(&activity("started", "/root/worker"), false).unwrap();
        assert_eq!(started["detail"]["childSessionId"], "child");
        assert_eq!(started["detail"]["description"], "/root/worker");
        let wrote = project_item(&activity("interacted", "/root"), false).unwrap();
        assert_eq!(wrote["type"], "notification");
        assert_eq!(wrote["message"], "Interacted with `/root`");
        assert_eq!(
            wrote["messageText"]["kind"],
            "codex.subagentActivity.interacted"
        );
        assert_eq!(project_item(&activity("interacted", "/root"), true), None);
        let ended = project_item(&activity("completed", "/root/worker"), false).unwrap();
        assert_eq!(ended["message"], "Completed `/root/worker`");
        let other = project_item(&activity("paused", "/root/worker"), false).unwrap();
        assert_eq!(other["type"], "unsupported");
    }

    #[test]
    fn web_search_actions_read_as_codexs_terminal_names_them() {
        let search = |action: Value| {
            let item = json!({"type":"webSearch","id":"w","query":"fallback","action":action});
            project_item(&item, false).unwrap()["detail"].clone()
        };
        assert_eq!(
            search(json!({"type":"openPage","url":"https://example.com"})),
            json!({"type":"fetch","url":"https://example.com"})
        );
        assert_eq!(
            search(json!({"type":"findInPage","url":"https://example.com","pattern":"term"}))["query"],
            "'term' in https://example.com"
        );
        assert_eq!(
            search(json!({"type":"search","query":null,"queries":["a","b"]}))["query"],
            "a, b"
        );
        assert_eq!(search(json!({"type":"other"}))["query"], "fallback");
    }

    #[test]
    fn mcp_calls_name_their_server_and_keep_images_apart() {
        let call = json!({
            "type":"mcpToolCall","id":"m","server":"browser","tool":"screenshot","status":"completed",
            "arguments":{"full":true},
            "result":{"content":[
                {"type":"text","text":"Took a screenshot"},
                {"type":"image","data":"iVBORw0KGgo=","mimeType":"image/png"},
                {"type":"resource_link","uri":"file:///shot.png","name":"shot"}
            ],"structuredContent":null,"_meta":null}
        });
        let item = project_item(&call, false).unwrap();
        assert_eq!(item["name"], "browser.screenshot");
        assert_eq!(
            item["detail"],
            json!({
                "type":"unknown","input":{"full":true},
                "output":"Took a screenshot\nlink: file:///shot.png",
                "images":[{"mimeType":"image/png","data":"iVBORw0KGgo="}]
            })
        );
        let running = json!({"type":"mcpToolCall","id":"m","server":"s","tool":"t","arguments":{},"result":null});
        assert!(project_item(&running, true).unwrap()["detail"]["output"].is_null());
    }

    #[test]
    fn completion_does_not_repeat_streamed_text_or_another_thread() {
        let mut stream = CodexEvents::default();
        let delta = json!({"method":"item/agentMessage/delta","params":{
            "threadId":"first","turnId":"turn","itemId":"message","delta":"hello"
        }});
        assert!(stream.receive(&delta, "other").is_none());
        assert_eq!(
            stream.receive(&delta, "first").unwrap()["item"]["text"],
            "hello"
        );
        let done = json!({"method":"item/completed","params":{
            "threadId":"first","turnId":"turn","item":{"type":"agentMessage","id":"message","text":"hello"}
        }});
        assert!(stream.receive(&done, "first").is_none());
    }
}
