//! Present the input and result of Claude's common tools in the Pane.
use super::claude_messages::prompt_text;
use serde_json::{Value, json};

/// A block that asks for a tool: Claude Code's own, an MCP connector's, or one the API runs.
pub(super) fn is_use(block: &Value) -> bool {
    matches!(
        block["type"].as_str(),
        Some("tool_use" | "server_tool_use" | "mcp_tool_use")
    )
}

/// A block that answers one.
pub(super) fn is_result(block: &Value) -> bool {
    matches!(
        block["type"].as_str(),
        Some(
            "tool_result"
                | "mcp_tool_result"
                | "web_fetch_tool_result"
                | "web_search_tool_result"
                | "code_execution_tool_result"
                | "bash_code_execution_tool_result"
                | "text_editor_code_execution_tool_result"
        )
    )
}

/// The row of `tool` once `result` answered it.
pub(super) fn result_row(tool: &Value, result: &Value) -> Value {
    // A tool the API runs reports a failure as an error object in place of its content.
    let failed = result["is_error"] == true
        || result["content"]["type"]
            .as_str()
            .is_some_and(|kind| kind.ends_with("_error"));
    let canceled =
        failed && prompt_text(&result["content"]).contains("[Request interrupted by user");
    let status = match (canceled, failed) {
        (true, _) => "canceled",
        (_, true) => "failed",
        _ => "completed",
    };
    super::claude_live::tool_row(tool, status, result["content"].clone(), failed && !canceled)
}

pub(super) fn detail(tool: &Value, output: Value) -> Value {
    let input = &tool["input"];
    let name = tool["name"].as_str().unwrap_or_default();
    let specific = match name {
        "Bash" | "bash" | "shell" | "exec_command" => shell(input, &output),
        "Read" | "read" | "read_file" | "view_file" => file("read", input, &output),
        "Write" | "write" | "write_file" | "create_file" => file("write", input, &output),
        "Edit" | "MultiEdit" | "multi_edit" | "edit" | "apply_patch" | "apply_diff"
        | "str_replace_editor" => file("edit", input, &output),
        "Grep" | "grep" => search("grep", input, &output),
        "Glob" | "glob" => search("glob", input, &output),
        "WebSearch" | "web_search" => search("web_search", input, &output),
        "search" => search("search", input, &output),
        "WebFetch" | "web_fetch" | "WebFetchTool" | "web_fetch_tool" | "webfetch" => {
            fetch(input, &output)
        }
        "Agent" | "Task" => Some(subagent(tool, &output)),
        _ => None,
    };
    specific.unwrap_or_else(|| json!({"type":"unknown","input":input,"output":output}))
}

fn text_field<'a>(value: &'a Value, fields: &[&str]) -> Option<&'a str> {
    fields.iter().find_map(|field| value[*field].as_str())
}

fn contents(value: &Value) -> Option<String> {
    text_field(value, &["output", "stdout", "content", "text", "result"])
        .map(str::to_owned)
        .or_else(|| {
            let text = prompt_text(value);
            (!text.is_empty()).then_some(text)
        })
}

fn shell(input: &Value, output: &Value) -> Option<Value> {
    let command = text_field(input, &["command", "cmd"])?;
    let mut detail = json!({"type":"shell","command":command});
    put(&mut detail, "cwd", text_field(input, &["cwd", "workdir"]));
    put(&mut detail, "output", contents(output));
    put(
        &mut detail,
        "exitCode",
        output["exitCode"]
            .as_i64()
            .or_else(|| output["code"].as_i64()),
    );
    Some(detail)
}

fn file(kind: &str, input: &Value, output: &Value) -> Option<Value> {
    let path = text_field(input, &["file_path", "filePath", "path", "file"])?;
    let mut detail = json!({"type":kind,"filePath":path});
    match kind {
        "read" => {
            put(&mut detail, "offset", input["offset"].as_u64());
            put(&mut detail, "limit", input["limit"].as_u64());
            put(&mut detail, "content", contents(output));
        }
        "write" => put(
            &mut detail,
            "content",
            text_field(input, &["content", "text"]),
        ),
        _ => {
            let first = &input["edits"][0];
            put(
                &mut detail,
                "oldString",
                text_field(input, &["old_string", "oldString"])
                    .or_else(|| text_field(first, &["old_string", "oldString"])),
            );
            put(
                &mut detail,
                "newString",
                text_field(input, &["new_string", "newString"])
                    .or_else(|| text_field(first, &["new_string", "newString"])),
            );
            put(
                &mut detail,
                "unifiedDiff",
                text_field(output, &["unifiedDiff", "patch", "diff"])
                    .or_else(|| text_field(input, &["patch", "diff"])),
            );
        }
    }
    Some(detail)
}

fn search(tool: &str, input: &Value, output: &Value) -> Option<Value> {
    let query = text_field(input, &["query", "pattern", "search", "keyword"])?;
    let mut detail = json!({"type":"search","toolName":tool,"query":query});
    put(
        &mut detail,
        "content",
        contents(output).or_else(|| search_results(output)),
    );
    for (key, value) in [
        ("numFiles", &output["numFiles"]),
        ("numMatches", &output["numMatches"]),
        ("durationMs", &output["durationMs"]),
    ] {
        put(&mut detail, key, value.as_u64());
    }
    for (key, value) in [
        ("filePaths", &output["filePaths"]),
        ("annotations", &output["annotations"]),
    ] {
        if let Some(array) = value.as_array() {
            let entries = array.iter().filter_map(Value::as_str).collect::<Vec<_>>();
            detail[key] = json!(entries);
        }
    }
    if let Some(mode) = input["output_mode"]
        .as_str()
        .filter(|mode| matches!(*mode, "content" | "files_with_matches" | "count"))
    {
        detail["mode"] = json!(mode);
    }
    Some(detail)
}

/// The pages a search the API ran found, one a line.
fn search_results(output: &Value) -> Option<String> {
    let lines = output
        .as_array()?
        .iter()
        .filter(|result| result["type"] == "web_search_result")
        .filter_map(|result| {
            let url = result["url"].as_str()?;
            Some(
                match result["title"].as_str().filter(|title| !title.is_empty()) {
                    Some(title) => format!("{title} - {url}"),
                    None => url.into(),
                },
            )
        })
        .collect::<Vec<_>>();
    (!lines.is_empty()).then(|| lines.join("\n"))
}

fn fetch(input: &Value, output: &Value) -> Option<Value> {
    let url = input["url"].as_str()?;
    let mut detail = json!({"type":"fetch","url":url});
    put(&mut detail, "prompt", input["prompt"].as_str());
    put(&mut detail, "result", contents(output));
    put(&mut detail, "code", output["code"].as_u64());
    put(&mut detail, "codeText", output["codeText"].as_str());
    Some(detail)
}

fn subagent(tool: &Value, output: &Value) -> Value {
    let input = &tool["input"];
    let mut detail = json!({"type":"sub_agent","childSessionId":tool["id"]});
    put(&mut detail, "subAgentType", input["subagent_type"].as_str());
    put(&mut detail, "description", input["description"].as_str());
    put(&mut detail, "log", contents(output));
    detail
}

fn put(target: &mut Value, key: &str, value: Option<impl serde::Serialize>) {
    if let Some(value) = value {
        target[key] = json!(value);
    }
}
