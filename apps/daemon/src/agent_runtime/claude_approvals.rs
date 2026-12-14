//! The choices Claude Code's terminal (2.1.332) offers when it asks for a tool or a plan, in its
//! words, and the answers its permission dialog gives for each of them.
use serde_json::{Value, json};

/// What the terminal sends a tool call the user turned down without words: stop and wait.
const STOP: &str = "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.";
/// What it sends before the words the user turned it down with; the turn goes on.
const TOLD: &str = "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). To tell you how to proceed, the user said:\n";
/// The same for a subagent's tool call, which never stops the turn.
const SUBAGENT_DENIED: &str = "Permission for this tool use was denied. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). Try a different approach or report the limitation to complete your task.";
const SUBAGENT_TOLD: &str = "Permission for this tool use was denied. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). The user said:\n";

/// A label longer than this is one the terminal does not offer.
const LABEL_SUBJECTS: usize = 160;
/// Nor does it list more rules and directories than this in one choice.
const LABEL_ENTRIES: usize = 8;

const BASH_TOOLS: [&str; 2] = ["Bash", "PowerShell"];
const FILE_TOOLS: [&str; 7] = [
    "Edit",
    "MultiEdit",
    "Write",
    "NotebookEdit",
    "Read",
    "Glob",
    "Grep",
];

pub(super) const YES: &str = "yes";
pub(super) const ALWAYS: &str = "yes-dont-ask-again";
pub(super) const NO: &str = "no";

/// "Yes, and don't ask again …": the permission updates it saves and what it says.
pub(super) struct Always {
    pub updates: Vec<Value>,
    label: String,
    words: Value,
}

/**
 * The choices for a tool's permission: Yes, the row that saves the request's suggestions when the
 * terminal would show one, and No, which takes the words the user tells Claude.
 */
pub(super) fn tool_actions(always: Option<&Always>) -> Vec<Value> {
    let mut actions = vec![json!({
        "id":YES,"label":"Yes","labelText":{"kind":"claude.approval.yes"},
        "behavior":"allow","variant":"primary",
    })];
    if let Some(always) = always {
        actions.push(json!({
            "id":ALWAYS,"label":always.label,"labelText":always.words,"behavior":"allow",
        }));
    }
    actions.push(no(
        "No",
        "claude.approval.no",
        "and tell Claude what to do differently",
        "claude.approval.noInput",
    ));
    actions
}

/**
 * The choices for a plan: keep the conversation and go on in the mode the terminal names (Bypass or
 * auto mode when planning began in one, else accepting edits), or in Default; or keep planning,
 * with what to change. Clearing the context first is the terminal's own doing, which the SDK
 * cannot ask for.
 */
pub(super) fn plan_actions(previous: Option<&str>) -> Vec<Value> {
    let (mode, label, kind) = match previous {
        Some("bypassPermissions") => (
            "bypassPermissions",
            "Yes, and switch to BYPASS PERMISSIONS (no further prompts) for this session",
            "claude.plan.bypass",
        ),
        Some("auto") => ("auto", "Yes, and use auto mode", "claude.plan.auto"),
        _ => (
            "acceptEdits",
            "Yes, auto-accept edits",
            "claude.plan.acceptEdits",
        ),
    };
    vec![
        json!({"id":plan_choice(mode),"label":label,"labelText":{"kind":kind},
            "behavior":"allow","variant":"primary"}),
        json!({"id":plan_choice("default"),"label":"Yes, manually approve edits",
            "labelText":{"kind":"claude.plan.manual"},"behavior":"allow"}),
        no(
            "No, keep planning",
            "claude.plan.keepPlanning",
            "Tell Claude what to change",
            "claude.plan.keepPlanningInput",
        ),
    ]
}

fn plan_choice(mode: &str) -> String {
    format!("yes-{mode}")
}

/// The mode a plan's choice goes on in.
pub(super) fn plan_mode(choice: &str) -> Option<&'static str> {
    ["acceptEdits", "auto", "bypassPermissions", "default"]
        .into_iter()
        .find(|mode| choice == plan_choice(mode))
}

fn no(label: &str, kind: &str, placeholder: &str, placeholder_kind: &str) -> Value {
    json!({
        "id":NO,"label":label,"labelText":{"kind":kind},"behavior":"deny","variant":"danger",
        "input":{"placeholder":placeholder,"placeholderText":{"kind":placeholder_kind}},
    })
}

/**
 * The terminal's No: the words the user wrote go to Claude after its rejection and the turn goes
 * on; without words Claude is told to stop and the turn stops. A subagent's call is only refused.
 */
pub(super) fn refusal(words: Option<&str>, subagent: bool) -> Value {
    let words = words.map(str::trim).filter(|words| !words.is_empty());
    let message = match (words, subagent) {
        (Some(words), false) => format!("{TOLD}{words}"),
        (Some(words), true) => format!("{SUBAGENT_TOLD}{words}"),
        (None, false) => STOP.into(),
        (None, true) => SUBAGENT_DENIED.into(),
    };
    json!({"behavior":"deny","message":message,"interrupt":words.is_none() && !subagent,
        "decisionClassification":"user_reject"})
}

/**
 * The "don't ask again" row the terminal's dialog for `tool` builds from the request's suggestions,
 * if it would show one: the suggestions it displays, worded as that dialog words them.
 */
pub(super) fn always(tool: &str, request: &Value, cwd: &str) -> Option<Always> {
    if request["suppress_always_allow_rule"] == true {
        return None;
    }
    let shown = request["permission_suggestions"]
        .as_array()?
        .iter()
        .filter(|update| {
            matches!(
                update["destination"].as_str(),
                Some("localSettings" | "session")
            ) && (!update["type"]
                .as_str()
                .is_some_and(|kind| kind.ends_with("Rules"))
                || update["behavior"] == "allow")
        })
        .collect::<Vec<_>>();
    if BASH_TOOLS.contains(&tool) {
        commands(tool, &shown, cwd)
    } else if FILE_TOOLS.contains(&tool) {
        files(&shown)
    } else if tool == "WebFetch" {
        domain(&shown)
    } else {
        rules(tool, &shown, cwd)
    }
}

/// A shell tool's dialog: the command prefixes, files to read and directories it allows.
fn commands(tool: &str, shown: &[&Value], cwd: &str) -> Option<Always> {
    let mut updates = Vec::new();
    let (mut prefixes, mut reads, mut directories) = (Vec::new(), Vec::new(), Vec::new());
    for update in shown {
        match update["type"].as_str() {
            Some("addRules") => {
                let mut kept = Vec::new();
                for rule in update["rules"].as_array().into_iter().flatten() {
                    let content = rule["ruleContent"].as_str().unwrap_or_default();
                    if rule["toolName"] == tool && !prefix(content).is_empty() {
                        push_new(&mut prefixes, prefix(content));
                    } else if rule["toolName"] == "Read" && !read_path(content).is_empty() {
                        push_new(&mut reads, read_path(content));
                    } else {
                        continue;
                    }
                    kept.push(rule.clone());
                }
                if !kept.is_empty() {
                    let mut update = (*update).clone();
                    update["rules"] = json!(kept);
                    updates.push(update);
                }
            }
            Some("addDirectories") => {
                let added = strings(&update["directories"]);
                if added.is_empty() {
                    continue;
                }
                for directory in &added {
                    push_new(&mut directories, directory.clone());
                }
                updates.push((*update).clone());
            }
            _ => {}
        }
    }
    if prefixes.len() + reads.len() + directories.len() > LABEL_ENTRIES
        || [&prefixes[..], &reads[..], &directories[..]]
            .concat()
            .join(" and ")
            .len()
            > LABEL_SUBJECTS
    {
        return None;
    }
    let paths = [&directories[..], &reads[..]].concat();
    let (label, words) = match (
        prefixes.is_empty(),
        directories.is_empty(),
        reads.is_empty(),
    ) {
        (true, true, true) => return None,
        (true, true, false) => (
            format!(
                "Yes, allow reading from {} from this project",
                listed(&reads)
            ),
            json!({"kind":"claude.approval.readProject","params":{"paths":listed(&reads)}}),
        ),
        (true, _, _) => (
            format!(
                "Yes, and always allow access to {} from this project",
                listed(&paths)
            ),
            json!({"kind":"claude.approval.accessProject","params":{"paths":listed(&paths)}}),
        ),
        (false, true, true) => (
            format!(
                "Yes, and don't ask again for {} commands in {cwd}",
                listed(&prefixes)
            ),
            json!({"kind":"claude.approval.commands",
                "params":{"commands":listed(&prefixes),"cwd":cwd}}),
        ),
        (false, _, _) if paths.len() == 1 && prefixes.len() == 1 => (
            format!(
                "Yes, and allow access to {} and {} commands",
                paths[0], prefixes[0]
            ),
            json!({"kind":"claude.approval.accessAndCommands",
                "params":{"paths":paths[0],"commands":prefixes[0]}}),
        ),
        (false, _, _) => (
            format!(
                "Yes, and allow {} access and {} commands",
                listed(&paths),
                listed(&prefixes)
            ),
            json!({"kind":"claude.approval.accessAndCommands",
                "params":{"paths":listed(&paths),"commands":listed(&prefixes)}}),
        ),
    };
    Some(Always {
        updates,
        label,
        words,
    })
}

/// A file tool's dialog: accepting edits, directories and files to read, for this session.
fn files(shown: &[&Value]) -> Option<Always> {
    let mut updates = Vec::new();
    let mut parts = Vec::new();
    let mut params = serde_json::Map::new();
    if let Some(update) = shown
        .iter()
        .find(|update| update["type"] == "setMode" && update["mode"] == "acceptEdits")
    {
        updates.push((*update).clone());
        parts.push("Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session".to_owned());
        params.insert("acceptEdits".into(), json!("true"));
    }
    if let Some(update) = shown
        .iter()
        .find(|update| update["type"] == "addDirectories")
    {
        let directories = strings(&update["directories"]);
        let said = directories.join(", ");
        if !directories.is_empty()
            && directories.len() <= LABEL_ENTRIES
            && said.len() <= LABEL_SUBJECTS
        {
            updates.push((*update).clone());
            parts.push(format!(
                "Yes, and always allow access to {said} for this session"
            ));
            params.insert("directories".into(), json!(said));
        }
    }
    let rules = shown
        .iter()
        .filter(|update| update["type"] == "addRules")
        .collect::<Vec<_>>();
    let reads = rules
        .iter()
        .flat_map(|update| update["rules"].as_array().into_iter().flatten())
        .filter(|rule| rule["toolName"] == "Read")
        .filter_map(|rule| rule["ruleContent"].as_str().map(read_path))
        .filter(|path| !path.is_empty())
        .fold(Vec::new(), |mut reads, path| {
            push_new(&mut reads, path);
            reads
        });
    if !reads.is_empty()
        && reads.len() <= LABEL_ENTRIES
        && reads.join(" and ").len() <= LABEL_SUBJECTS
    {
        updates.extend(rules.iter().map(|update| (**update).clone()));
        parts.push(format!(
            "Yes, allow reading from {} during this session",
            listed(&reads)
        ));
        params.insert("reads".into(), json!(listed(&reads)));
    }
    if parts.is_empty() {
        return None;
    }
    Some(Always {
        updates,
        label: parts.join("; "),
        words: json!({"kind":"claude.approval.session","params":params}),
    })
}

/// WebFetch's dialog: the domain it fetches from.
fn domain(shown: &[&Value]) -> Option<Always> {
    let update = shown.iter().find(|update| update["type"] == "addRules")?;
    let [rule] = update["rules"].as_array()?.as_slice() else {
        return None;
    };
    let host = rule["ruleContent"].as_str()?.strip_prefix("domain:")?;
    if rule["toolName"] != "WebFetch" || host.is_empty() || host.contains('*') {
        return None;
    }
    Some(Always {
        updates: vec![(*update).clone()],
        label: format!("Yes, and don't ask again for {host}"),
        words: json!({"kind":"claude.approval.subject","params":{"subject":host}}),
    })
}

/// Any other tool's dialog: the tool itself in the session's directory, or the rules it saves.
fn rules(tool: &str, shown: &[&Value], cwd: &str) -> Option<Always> {
    let updates = shown
        .iter()
        .filter(|update| update["type"] == "addRules")
        .map(|update| (*update).clone())
        .collect::<Vec<_>>();
    let rules = updates
        .iter()
        .flat_map(|update| update["rules"].as_array().into_iter().flatten())
        .collect::<Vec<_>>();
    if rules.is_empty() || rules.len() > LABEL_ENTRIES {
        return None;
    }
    if let [rule] = rules.as_slice()
        && rule["toolName"] == tool
        && rule["ruleContent"].is_null()
    {
        return Some(Always {
            label: format!("Yes, and don't ask again for {tool} commands in {cwd}"),
            words: json!({"kind":"claude.approval.tool","params":{"tool":tool,"cwd":cwd}}),
            updates,
        });
    }
    let mut named = Vec::new();
    for rule in rules {
        let name = rule["toolName"].as_str()?;
        push_new(
            &mut named,
            match rule["ruleContent"].as_str() {
                Some(content) => format!("{name}({content})"),
                None => name.to_owned(),
            },
        );
    }
    if named.join(" and ").len() > LABEL_SUBJECTS {
        return None;
    }
    let subject = listed(&named);
    Some(Always {
        label: format!("Yes, and don't ask again for {subject}"),
        words: json!({"kind":"claude.approval.subject","params":{"subject":subject}}),
        updates,
    })
}

/// A command rule's prefix as the terminal names it, without its trailing wildcard.
fn prefix(content: &str) -> String {
    content
        .strip_suffix(":*")
        .or_else(|| content.strip_suffix(" *"))
        .unwrap_or(content)
        .to_owned()
}

/// A Read rule's path as the terminal names it.
fn read_path(content: &str) -> String {
    let path = content.strip_suffix("/**").unwrap_or(content);
    let path = path.strip_prefix("./").unwrap_or(path);
    match path.strip_prefix("//") {
        Some(rest) => format!("/{rest}"),
        None => path.to_owned(),
    }
}

fn strings(value: &Value) -> Vec<String> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|text| !text.trim().is_empty())
        .map(str::to_owned)
        .collect()
}

fn push_new(list: &mut Vec<String>, item: String) {
    if !list.contains(&item) {
        list.push(item);
    }
}

/// `a`, `a and b`, or `a, b, and c`.
fn listed(items: &[String]) -> String {
    match items {
        [] => String::new(),
        [one] => one.clone(),
        [one, two] => format!("{one} and {two}"),
        [rest @ .., last] => format!("{}, and {last}", rest.join(", ")),
    }
}

/// The session's directory as the terminal names it, from the user's home.
pub(super) fn home_relative(cwd: &str, home: Option<&str>) -> String {
    match home
        .filter(|home| !home.is_empty())
        .and_then(|home| cwd.strip_prefix(home))
    {
        Some("") => "~".into(),
        Some(rest) if rest.starts_with('/') => format!("~{rest}"),
        _ => cwd.into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(tool: &str, suggestions: Value) -> Option<Always> {
        always(
            tool,
            &json!({"permission_suggestions":suggestions}),
            "~/work/app",
        )
    }

    #[test]
    fn a_command_rule_is_offered_as_the_terminal_words_it() {
        let suggestions = json!([{"type":"addRules","behavior":"allow","destination":"localSettings",
            "rules":[{"toolName":"Bash","ruleContent":"npm test:*"}]}]);
        let offer = row("Bash", suggestions.clone()).unwrap();
        assert_eq!(
            offer.label,
            "Yes, and don't ask again for npm test commands in ~/work/app"
        );
        assert_eq!(offer.updates, suggestions.as_array().unwrap().clone());
        let two = json!([{"type":"addRules","behavior":"allow","destination":"localSettings",
            "rules":[{"toolName":"Bash","ruleContent":"mkdir:*"},{"toolName":"Bash","ruleContent":"touch:*"}]},
            {"type":"addDirectories","directories":["/tmp/out"],"destination":"session"}]);
        assert_eq!(
            row("Bash", two).unwrap().label,
            "Yes, and allow /tmp/out access and mkdir and touch commands"
        );
        let directory =
            json!([{"type":"addDirectories","directories":["/tmp/out"],"destination":"session"}]);
        assert_eq!(
            row("Bash", directory).unwrap().label,
            "Yes, and always allow access to /tmp/out from this project"
        );
    }

    /// Requests Claude Code 2.1.332 sent for a Bash call and a Write, as captured.
    #[test]
    fn captured_requests_offer_what_their_dialogs_show() {
        let bash = json!({"subtype":"can_use_tool","tool_name":"Bash",
            "input":{"command":"mkdir -p perm-probe-dir/sub"},
            "permission_suggestions":[
                {"type":"addRules","rules":[{"toolName":"Bash","ruleContent":"mkdir -p perm-probe-dir/sub"}],
                    "behavior":"allow","destination":"localSettings"},
                {"type":"addDirectories","directories":["/private/tmp/proj/perm-probe-dir"],"destination":"session"},
                {"type":"setMode","mode":"acceptEdits","destination":"session"}],
            "blocked_path":"/private/tmp/proj/perm-probe-dir/sub","tool_use_id":"toolu_1"});
        let offer = always("Bash", &bash, "/private/tmp/proj").unwrap();
        assert_eq!(
            offer.label,
            "Yes, and allow access to /private/tmp/proj/perm-probe-dir and mkdir -p perm-probe-dir/sub commands"
        );
        // The Bash dialog shows and saves rules and directories, not the mode.
        assert_eq!(
            offer.updates,
            bash["permission_suggestions"].as_array().unwrap()[..2]
        );
        let write = json!({"subtype":"can_use_tool","tool_name":"Write",
            "input":{"file_path":"/private/tmp/proj/notes.txt","content":"hi"},
            "permission_suggestions":[{"type":"setMode","mode":"acceptEdits","destination":"session"}]});
        assert_eq!(
            always("Write", &write, "/private/tmp/proj").unwrap().label,
            "Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session"
        );
    }

    #[test]
    fn suggestions_the_dialog_does_not_show_are_not_offered() {
        let elsewhere = json!([{"type":"addRules","behavior":"allow","destination":"userSettings",
            "rules":[{"toolName":"Bash","ruleContent":"ls:*"}]}]);
        assert!(row("Bash", elsewhere).is_none());
        let suppressed = json!({"suppress_always_allow_rule":true,"permission_suggestions":[
            {"type":"addRules","behavior":"allow","destination":"localSettings","rules":[{"toolName":"WebSearch"}]}]});
        assert!(always("WebSearch", &suppressed, "~").is_none());
        assert!(always("WebSearch", &json!({}), "~").is_none());
    }

    #[test]
    fn file_tools_offer_the_session_rows() {
        let suggestions = json!([{"type":"setMode","mode":"acceptEdits","destination":"session"},
            {"type":"addDirectories","directories":["/tmp/out"],"destination":"session"}]);
        let offer = row("Write", suggestions.clone()).unwrap();
        assert_eq!(
            offer.label,
            "Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session; Yes, and always allow access to /tmp/out for this session"
        );
        assert_eq!(offer.updates, suggestions.as_array().unwrap().clone());
        assert_eq!(
            offer.words,
            json!({"kind":"claude.approval.session","params":{"acceptEdits":"true","directories":"/tmp/out"}})
        );
    }

    #[test]
    fn other_tools_name_the_rule_they_save() {
        let tool = json!([{"type":"addRules","behavior":"allow","destination":"localSettings",
            "rules":[{"toolName":"WebSearch"}]}]);
        assert_eq!(
            row("WebSearch", tool).unwrap().label,
            "Yes, and don't ask again for WebSearch commands in ~/work/app"
        );
        let fetch = json!([{"type":"addRules","behavior":"allow","destination":"localSettings",
            "rules":[{"toolName":"WebFetch","ruleContent":"domain:example.com"}]}]);
        assert_eq!(
            row("WebFetch", fetch).unwrap().label,
            "Yes, and don't ask again for example.com"
        );
        let mcp = json!([{"type":"addRules","behavior":"allow","destination":"localSettings",
            "rules":[{"toolName":"mcp__docs__search"},{"toolName":"mcp__docs__read"}]}]);
        assert_eq!(
            row("mcp__docs__search", mcp).unwrap().label,
            "Yes, and don't ask again for mcp__docs__search and mcp__docs__read"
        );
    }

    #[test]
    fn no_stops_the_turn_unless_the_user_says_what_to_do() {
        assert_eq!(
            refusal(None, false),
            json!({"behavior":"deny","message":STOP,"interrupt":true,"decisionClassification":"user_reject"})
        );
        let told = refusal(Some(" use pnpm "), false);
        assert_eq!(told["message"], format!("{TOLD}use pnpm"));
        assert_eq!(told["interrupt"], false);
        assert_eq!(refusal(Some("  "), true)["message"], SUBAGENT_DENIED);
        assert_eq!(refusal(None, true)["interrupt"], false);
    }

    #[test]
    fn a_plan_offers_the_mode_it_was_planned_from_and_default() {
        let ids = |previous| {
            plan_actions(previous)
                .iter()
                .map(|action| action["id"].as_str().unwrap().to_owned())
                .collect::<Vec<_>>()
        };
        assert_eq!(
            ids(None),
            ["yes-acceptEdits", "yes-default", NO].map(str::to_owned)
        );
        assert_eq!(ids(Some("auto"))[0], "yes-auto");
        assert_eq!(ids(Some("bypassPermissions"))[0], "yes-bypassPermissions");
        assert_eq!(plan_mode("yes-default"), Some("default"));
        assert_eq!(plan_mode(NO), None);
        assert_eq!(home_relative("/Users/me/work", Some("/Users/me")), "~/work");
        assert_eq!(
            home_relative("/Users/meow", Some("/Users/me")),
            "/Users/meow"
        );
    }
}
