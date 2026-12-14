//! An ACP tool call in the Pane's tool views: its `kind`, `locations`, `content` and raw input.
use super::{acp_extensions::Vendor, antigravity_tools};
use serde_json::{Value, json};

/// The detail the Pane draws for a tool call. A diff the call reports is an edit (or a new file's
/// write); a command, file read, search or fetch takes its view when the call names what it ran,
/// read or looked for. Anything else keeps its raw input and output.
pub(super) fn detail(vendor: Vendor, kind: &str, tool: &Value) -> Value {
    if vendor == Vendor::Antigravity
        && let Some(detail) = antigravity_tools::subagent(tool)
    {
        return detail;
    }
    let input = &tool["rawInput"];
    let diffs = parts(tool, "diff").collect::<Vec<_>>();
    if let [diff] = diffs.as_slice()
        && let Some(path) = diff["path"].as_str()
    {
        let new = diff["newText"].as_str().unwrap_or_default();
        return match diff["oldText"].as_str() {
            Some(old) => json!({"type":"edit","filePath":path,"oldString":old,"newString":new}),
            None => json!({"type":"write","filePath":path,"content":new}),
        };
    }
    let text = text(tool);
    let detail = match kind {
        "execute" => command(input, tool).map(|command| {
            let mut detail = json!({"type":"shell","command":command});
            let mut code = ["exitCode", "exit_code"]
                .iter()
                .find_map(|key| tool["rawOutput"][*key].as_i64());
            if let Some(text) = text {
                let normalized = (vendor == Vendor::Antigravity)
                    .then(|| antigravity_tools::command_output(&text))
                    .flatten();
                let output = match normalized {
                    Some((output, exit)) => {
                        code = code.or(exit);
                        output
                    }
                    None => text,
                };
                detail["output"] = json!(output);
            }
            if let Some(code) = code {
                detail["exitCode"] = json!(code);
            }
            detail
        }),
        "read" => path(tool).map(|path| {
            let mut detail = json!({"type":"read","filePath":path});
            if let Some(text) = text {
                match (vendor == Vendor::Antigravity)
                    .then(|| antigravity_tools::read_output(&text))
                    .flatten()
                {
                    Some((content, first)) => {
                        detail["content"] = json!(content);
                        detail["offset"] = json!(first);
                    }
                    None => detail["content"] = json!(text),
                }
            }
            detail
        }),
        "search" => field(input, &["query", "pattern", "Query", "Pattern"])
            .or_else(|| title(tool))
            .map(|query| {
                let mut detail = json!({"type":"search","query":query});
                if let Some(text) = text {
                    detail["content"] = json!(text);
                }
                detail
            }),
        "fetch" => field(input, &["url", "Url", "URL"])
            .or_else(|| title(tool))
            .map(|url| {
                let mut detail = json!({"type":"fetch","url":url});
                if let Some(text) = text {
                    detail["result"] = json!(text);
                }
                detail
            }),
        _ => None,
    };
    detail.unwrap_or_else(|| json!({"type":"unknown","input":input,"output":output(tool)}))
}

/// What the call returned: its raw output, else its content.
pub(super) fn output(tool: &Value) -> &Value {
    tool.get("rawOutput").unwrap_or(&tool["content"])
}

fn parts<'a>(tool: &'a Value, kind: &'a str) -> impl Iterator<Item = &'a Value> {
    tool["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(move |part| part["type"] == kind)
}

/// The text the call's content carries, else its raw output when that is text.
fn text(tool: &Value) -> Option<String> {
    let texts = parts(tool, "content")
        .filter_map(|part| part["content"]["text"].as_str())
        .collect::<Vec<_>>();
    if texts.is_empty() {
        tool["rawOutput"].as_str().map(str::to_owned)
    } else {
        Some(texts.join("\n"))
    }
}

fn field(input: &Value, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|key| input[*key].as_str())
        .filter(|value| !value.trim().is_empty())
        .map(str::to_owned)
}

fn title(tool: &Value) -> Option<String> {
    tool["title"]
        .as_str()
        .filter(|title| !title.trim().is_empty())
        .map(str::to_owned)
}

fn command(input: &Value, tool: &Value) -> Option<String> {
    if let Some(argv) = input["command"].as_array() {
        let words = argv.iter().filter_map(Value::as_str).collect::<Vec<_>>();
        if !words.is_empty() {
            return Some(words.join(" "));
        }
    }
    field(input, &["command", "cmd", "CommandLine"]).or_else(|| title(tool))
}

fn path(tool: &Value) -> Option<String> {
    tool["locations"]
        .as_array()
        .into_iter()
        .flatten()
        .find_map(|location| location["path"].as_str())
        .map(str::to_owned)
        .or_else(|| {
            field(
                &tool["rawInput"],
                &["path", "filePath", "file_path", "Path"],
            )
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reported_diff_is_an_edit_even_beside_an_empty_raw_output() {
        let edit = json!({"kind":"edit","rawInput":{"Path":"/w/calc.py"},"rawOutput":{},
            "content":[{"type":"diff","path":"/w/calc.py","oldText":"a\n","newText":"a\nb\n"}]});
        assert_eq!(
            detail(Vendor::Antigravity, "edit", &edit),
            json!({"type":"edit","filePath":"/w/calc.py","oldString":"a\n","newString":"a\nb\n"})
        );
        let created = json!({"rawOutput":{},"content":[{"type":"diff","path":"/w/plan.md","newText":"# Plan\n"}]});
        assert_eq!(
            detail(Vendor::Generic, "edit", &created),
            json!({"type":"write","filePath":"/w/plan.md","content":"# Plan\n"})
        );
    }

    #[test]
    fn commands_reads_searches_and_fetches_take_their_views() {
        let run = json!({"title":"git status","rawInput":{"CommandLine":"git status --short"},
            "rawOutput":{"output":"…","exit_code":0},
            "content":[{"type":"content","content":{"type":"text","text":"Created At: x\nCompleted At: y\nCommand exited with code 0.\n\nCommand output:\n M a\r\n"}}]});
        assert_eq!(
            detail(Vendor::Antigravity, "execute", &run),
            json!({"type":"shell","command":"git status --short","output":" M a\n","exitCode":0})
        );
        let generic = json!({"title":"ls","rawInput":{"command":["ls","-a"]},"content":[{"type":"content","content":{"type":"text","text":"Command output:\nx"}}]});
        assert_eq!(
            detail(Vendor::Generic, "execute", &generic),
            json!({"type":"shell","command":"ls -a","output":"Command output:\nx"})
        );
        let read = json!({"locations":[{"path":"/w/a.py"}],"rawOutput":"Showing lines 2-3 of 3\n2: x\n3: y"});
        assert_eq!(
            detail(Vendor::Antigravity, "read", &read),
            json!({"type":"read","filePath":"/w/a.py","content":"x\ny","offset":2})
        );
        let search = json!({"title":"Search","rawInput":{"query":"stoa"},"content":[{"type":"content","content":{"type":"text","text":"found"}}]});
        assert_eq!(
            detail(Vendor::Generic, "search", &search),
            json!({"type":"search","query":"stoa","content":"found"})
        );
        let fetch = json!({"rawInput":{"url":"https://example.com"},"rawOutput":"Example"});
        assert_eq!(
            detail(Vendor::Generic, "fetch", &fetch),
            json!({"type":"fetch","url":"https://example.com","result":"Example"})
        );
    }

    #[test]
    fn other_kinds_and_calls_without_a_subject_keep_raw_details() {
        let steps = json!({"rawInput":{"steps":[]},"rawOutput":"OK"});
        assert_eq!(
            detail(Vendor::Antigravity, "other", &steps),
            json!({"type":"unknown","input":{"steps":[]},"output":"OK"})
        );
        let read = json!({"rawInput":{},"content":[{"type":"content","content":{"type":"text","text":"x"}}]});
        assert_eq!(detail(Vendor::Generic, "read", &read)["type"], "unknown");
        let edit = json!({"rawInput":{"Path":"/w/a"}});
        assert_eq!(
            detail(Vendor::Antigravity, "edit", &edit)["type"],
            "unknown"
        );
    }
}
