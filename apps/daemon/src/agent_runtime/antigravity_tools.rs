//! Read the forms Antigravity (`agy acp`) gives its own tools' results, its step checklist and the
//! subagents it starts.
use serde_json::{Value, json};

/// The step checklist agy keeps with its `update_steps` tool, as the agent's task list. Its CLI
/// shows the list under the status line rather than as a tool call.
pub(super) fn steps_todo(tool: &Value) -> Option<Value> {
    if tool["name"] != "update_steps" {
        return None;
    }
    let items = tool["rawInput"]["steps"]
        .as_array()?
        .iter()
        .map(|step| {
            let text = step["title"].as_str()?.trim();
            let status = match step["status"].as_str()? {
                "done" => "completed",
                "in_progress" => "in_progress",
                "pending" => "pending",
                _ => return None,
            };
            Some(json!({"text":text,"completed":status == "completed","status":status}))
        })
        .collect::<Option<Vec<_>>>()?;
    Some(json!({"type":"todo","items":items}))
}

/// An `invoke_subagent` call as the subagent it starts: the role agy gave it (else its type) and the
/// task. agy reports the call done at once; the subagent's own work is in its own conversation.
pub(super) fn subagent(tool: &Value) -> Option<Value> {
    if tool["name"] != "invoke_subagent" {
        return None;
    }
    let input = &tool["rawInput"];
    let text = |key: &str| input[key].as_str().filter(|value| !value.trim().is_empty());
    let mut detail = json!({"type":"sub_agent"});
    if let Some(name) = text("Role").or_else(|| text("TypeName")) {
        detail["subAgentType"] = json!(name);
    }
    if let Some(task) = text("Prompt") {
        detail["description"] = json!(task);
    }
    Some(detail)
}

/// A `run_command` result without the times agy puts above it: the command's output and exit code.
/// None when the text is not in that form, such as a command agy moved to the background.
pub(super) fn command_output(text: &str) -> Option<(String, Option<i64>)> {
    let mut rest = text;
    while rest.starts_with("Created At: ") || rest.starts_with("Completed At: ") {
        rest = rest.split_once('\n').map_or("", |(_, after)| after);
    }
    let mut code = None;
    if let Some(after) = rest.strip_prefix("Command exited with code ") {
        let (line, after) = after.split_once('\n').unwrap_or((after, ""));
        code = Some(line.trim_end_matches('.').trim().parse::<i64>().ok()?);
        rest = after.trim_start_matches('\n');
    }
    let output = rest.strip_prefix("Command output:")?;
    let output = output.strip_prefix('\n').unwrap_or(output);
    Some((output.replace("\r\n", "\n"), code))
}

/// A `read_file` result as the file's lines and the line they start at, without agy's heading and
/// line numbers. None unless every line carries the number that follows the last.
pub(super) fn read_output(text: &str) -> Option<(String, u64)> {
    let (heading, body) = text.split_once('\n')?;
    let range = heading
        .strip_prefix("Showing lines ")
        .or_else(|| heading.strip_prefix("Partial read (lines "))?;
    let first = range
        .split(['-', ' '])
        .next()?
        .parse::<u64>()
        .ok()
        .filter(|line| *line > 0)?;
    let mut lines = Vec::new();
    for (number, line) in (first..).zip(body.split('\n')) {
        let prefix = format!("{number}: ");
        lines.push(
            line.strip_prefix(&prefix)
                .or_else(|| (line == format!("{number}:")).then_some(""))?,
        );
    }
    Some((lines.join("\n"), first))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_step_checklist_is_a_task_list_and_other_calls_are_not() {
        let steps = json!({"name":"update_steps","rawInput":{"steps":[
            {"status":"done","title":"Read README.md"},
            {"status":"in_progress","title":"Grep repo"},
            {"status":"pending","title":"Add sub"},
        ]}});
        assert_eq!(
            steps_todo(&steps),
            Some(json!({"type":"todo","items":[
                {"text":"Read README.md","completed":true,"status":"completed"},
                {"text":"Grep repo","completed":false,"status":"in_progress"},
                {"text":"Add sub","completed":false,"status":"pending"},
            ]}))
        );
        let unknown =
            json!({"name":"update_steps","rawInput":{"steps":[{"status":"blocked","title":"x"}]}});
        assert_eq!(steps_todo(&unknown), None);
        assert_eq!(
            steps_todo(&json!({"name":"read_file","rawInput":{"steps":[]}})),
            None
        );
    }

    #[test]
    fn a_subagent_call_is_the_subagent_it_starts() {
        let call = json!({"name":"invoke_subagent","rawInput":{"Prompt":"Read README.md",
            "Role":"File Reader","TypeName":"research"}});
        assert_eq!(
            subagent(&call),
            Some(
                json!({"type":"sub_agent","subAgentType":"File Reader","description":"Read README.md"})
            )
        );
        let unnamed = json!({"name":"invoke_subagent","rawInput":{"TypeName":"research"}});
        assert_eq!(
            subagent(&unnamed),
            Some(json!({"type":"sub_agent","subAgentType":"research"}))
        );
        assert_eq!(subagent(&json!({"name":"read_file"})), None);
    }

    #[test]
    fn command_results_lose_agy_times_and_keep_output_and_exit_code() {
        let text = "Created At: 2026-12-01T23:31:38+09:00\nCompleted At: 2026-12-01T23:31:39+09:00\nCommand exited with code 2.\n\nCommand output:\n M calc.py\r\n";
        assert_eq!(command_output(text), Some((" M calc.py\n".into(), Some(2))));
        assert_eq!(
            command_output("Command exited with code 0.\n\nCommand output:\nbg-done\r\n"),
            Some(("bg-done\n".into(), Some(0)))
        );
        assert_eq!(
            command_output("Created At: x\nTool is running as a background task"),
            None
        );
    }

    #[test]
    fn file_reads_lose_agy_heading_and_line_numbers() {
        assert_eq!(
            read_output("Showing lines 3-5 of 9\n3: def add(a, b):\n4:\n5:     return a + b"),
            Some(("def add(a, b):\n\n    return a + b".into(), 3))
        );
        assert_eq!(
            read_output("Partial read (lines 1-2 of 2). Showing bytes 0-9.\n1: a\n2: b"),
            Some(("a\nb".into(), 1))
        );
        assert_eq!(read_output("Showing lines 1-2 of 2\n1: a\nb"), None);
        assert_eq!(read_output("Showing binary file of type image/png"), None);
    }
}
