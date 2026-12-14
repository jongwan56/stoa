//! Commands understood by the installed Codex app-server and the skills it found.
use crate::error::DaemonResult;
use serde_json::{Value, json};

#[derive(Default)]
pub(super) struct Skills(Vec<Skill>);

struct Skill {
    name: String,
    path: String,
    description: String,
}

impl Skills {
    pub(super) fn from_reply(reply: &Value) -> Self {
        Self(
            reply["data"]
                .as_array()
                .into_iter()
                .flatten()
                .flat_map(|entry| entry["skills"].as_array().into_iter().flatten())
                .filter(|skill| skill["enabled"] != false)
                .filter_map(|skill| {
                    Some(Skill {
                        name: skill["name"].as_str()?.into(),
                        path: skill["path"].as_str()?.into(),
                        description: skill["description"].as_str().unwrap_or_default().into(),
                    })
                })
                .collect(),
        )
    }

    pub(super) fn inventory(&self, mut commands: Vec<Value>) -> Vec<Value> {
        commands.push(json!({
            "name":"compact","description":"Summarize conversation to prevent hitting the context limit",
            "argumentHint":"","kind":"command",
        }));
        commands.push(json!({
            "name":"review","description":"Review my current changes and find issues",
            "argumentHint":"[instructions]","kind":"command",
        }));
        commands.push(json!({
            "name":"goal","description":"Set, pause, resume, or clear the agent's goal",
            "argumentHint":"[<objective>|pause|resume|clear]","kind":"command",
        }));
        commands.extend(self.0.iter().map(|skill| {
            json!({
                "name":skill.name,"description":skill.description,"argumentHint":"","kind":"skill",
            })
        }));
        commands.sort_by(|left, right| left["name"].as_str().cmp(&right["name"].as_str()));
        commands
    }

    pub(super) fn input(&self, name: &str, args: &str) -> Option<Vec<Value>> {
        let skill = self.0.iter().find(|skill| skill.name == name)?;
        let text = if args.is_empty() {
            format!("${name}")
        } else {
            format!("${name} {args}")
        };
        Some(vec![
            json!({"type":"skill","name":skill.name,"path":skill.path}),
            json!({"type":"text","text":text,"text_elements":[]}),
        ])
    }
}

pub(super) struct Command {
    operation: &'static str,
    params: Value,
    notice: Option<Value>,
    failure_kind: &'static str,
    failure_action: &'static str,
}

/// Codex 0.172 terminal commands that act only in the terminal or through operations Stoa does
/// not offer from the Composer; Codex's terminal never sends them to the model. `/init` sends a
/// prompt there and still goes to the model; `/compact`, `/goal` and `/review` run here, and
/// Stoa's Composer runs its own `/clear`, `/new`, `/exit` and `/quit`.
const TERMINAL_ONLY: &[&str] = &[
    "model",
    "presets",
    "daybreak",
    "ide",
    "permissions",
    "keymap",
    "vim",
    "setup-default-sandbox",
    "experimental",
    "approve",
    "memories",
    "skills",
    "import",
    "hooks",
    "rename",
    "archive",
    "delete",
    "resume",
    "fork",
    "worktree",
    "app",
    "config",
    "recap",
    "plan",
    "voice",
    "agents",
    "subagents",
    "side",
    "btw",
    "copy",
    "export",
    "raw",
    "tui",
    "diff",
    "mention",
    "status",
    "daemon",
    "rc",
    "remote",
    "warnings",
    "cd",
    "pwd",
    "cwd",
    "usage",
    "debug-config",
    "title",
    "statusline",
    "theme",
    "pets",
    "pet",
    "mcp",
    "apps",
    "plugins",
    "logout",
    "feedback",
    "rollout",
    "ps",
    "stop",
    "clean",
    "test-approval",
    "debug-m-drop",
    "debug-m-update",
];

/// Why a message that is a Codex terminal command is not sent, if it is one (`/goal edit` opens
/// the terminal's editor).
pub(super) fn terminal_only(name: &str, args: &str) -> Option<String> {
    let command = if name == "goal" && args.eq_ignore_ascii_case("edit") {
        "/goal edit".to_owned()
    } else if TERMINAL_ONLY.contains(&name) {
        format!("/{name}")
    } else {
        return None;
    };
    Some(stoa_text::text!(
        "daemonAgents.codex.terminalOnly",
        command = command
    ))
}

impl Command {
    /// `!command` runs in the thread's shell outside the sandbox, without a model turn, as in
    /// Codex's terminal; a bare `!` says how.
    pub(super) fn shell(command: &str, thread: &str) -> Self {
        let command = command.trim();
        Self {
            operation: if command.is_empty() {
                ""
            } else {
                "thread/shellCommand"
            },
            params: json!({"threadId":thread,"command":command}),
            notice: command.is_empty().then(|| {
                notice(
                    "info",
                    "Prefix a command with ! to run it locally\nExample: !ls".into(),
                    "shellUsage",
                    Value::Null,
                )
            }),
            failure_kind: "shellFailed",
            failure_action: "run the command",
        }
    }

    pub(super) fn new(name: &str, args: &str, thread: &str) -> Option<Self> {
        if name == "review" {
            // A bare `/review` reviews the current changes, as the command describes itself.
            let target = if args.is_empty() {
                json!({"type":"uncommittedChanges"})
            } else {
                json!({"type":"custom","instructions":args})
            };
            return Some(Self {
                operation: "review/start",
                params: json!({"threadId":thread,"target":target,"delivery":"inline"}),
                notice: None,
                failure_kind: "reviewFailed",
                failure_action: "start a review",
            });
        }
        if name == "compact" {
            return Some(Self {
                operation: "thread/compact/start",
                params: json!({"threadId":thread}),
                notice: None,
                failure_kind: "compactFailed",
                failure_action: "compact context",
            });
        }
        if name != "goal" {
            return None;
        }
        let (operation, params, body, kind, fields) = match args.to_ascii_lowercase().as_str() {
            // Shown from the goal Codex reads back.
            "" => (
                "thread/goal/get",
                json!({"threadId":thread}),
                String::new(),
                "",
                Value::Null,
            ),
            "pause" => (
                "thread/goal/set",
                json!({"threadId":thread,"status":"paused","origin":"user"}),
                "Goal paused.".into(),
                "goalPaused",
                Value::Null,
            ),
            "resume" => (
                "thread/goal/set",
                json!({"threadId":thread,"status":"active","origin":"user"}),
                "Goal resumed.".into(),
                "goalResumed",
                Value::Null,
            ),
            "clear" => (
                "thread/goal/clear",
                json!({"threadId":thread}),
                "Goal cleared.".into(),
                "goalCleared",
                Value::Null,
            ),
            _ => (
                "thread/goal/set",
                json!({"threadId":thread,"status":"active","objective":args,"origin":"user"}),
                format!("Goal set: {args}"),
                "goalSet",
                json!({"objective":args}),
            ),
        };
        Some(Self {
            operation,
            params,
            notice: Some(notice("info", body, kind, fields)),
            failure_kind: "goalFailed",
            failure_action: "update goal",
        })
    }

    pub(super) async fn run(self, caller: crate::provider_rpc::Caller) -> Option<Value> {
        if self.operation.is_empty() {
            return self.notice;
        }
        let result: DaemonResult<Value> = caller
            .request(
                self.operation,
                self.params,
                std::time::Duration::from_secs(30),
            )
            .await
            .and_then(super::codex_live::reply_result);
        match result {
            Ok(result) if self.operation == "thread/goal/get" => Some(goal_notice(&result["goal"])),
            Ok(_) => self.notice,
            Err(error) => {
                let message = error.user_message();
                Some(notice(
                    "error",
                    format!("Failed to {}: {message}", self.failure_action),
                    self.failure_kind,
                    json!({"error":message}),
                ))
            }
        }
    }
}

/// The goal as Codex's terminal shows it for `/goal`: its facts and the commands that change it,
/// or the usage when there is none.
fn goal_notice(goal: &Value) -> Value {
    let Some(objective) = goal["objective"].as_str() else {
        return notice(
            "info",
            "Usage: /goal [<objective>|clear|pause|resume]\nNo goal is currently set.".into(),
            "goalUsage",
            Value::Null,
        );
    };
    let status = goal["status"].as_str().unwrap_or_default();
    let label = match status {
        "active" => "active",
        "paused" => "paused",
        "blocked" => "stalled",
        "usageLimited" => "usage limited",
        "budgetLimited" => "limited by budget",
        _ => "complete",
    };
    let commands = match status {
        "active" => "/goal pause, /goal clear",
        "paused" | "blocked" | "usageLimited" => "/goal resume, /goal clear",
        _ => "/goal clear",
    };
    let time = elapsed(goal["timeUsedSeconds"].as_i64().unwrap_or_default());
    let tokens = compact_tokens(goal["tokensUsed"].as_i64().unwrap_or_default());
    let budget = goal["tokenBudget"].as_i64().map(compact_tokens);
    let mut message = format!(
        "Goal\nStatus: {label}\nObjective: {objective}\nTime used: {time}\nTokens used: {tokens}"
    );
    if let Some(budget) = &budget {
        message.push_str(&format!("\nToken budget: {budget}"));
    }
    message.push_str(&format!("\n\nCommands: {commands}"));
    let mut fields = json!({
        "status":status,"objective":objective,"time":time,"tokens":tokens,"commands":commands,
    });
    if let Some(budget) = budget {
        fields["budget"] = json!(budget);
    }
    notice("info", message, "goalShown", fields)
}

/// `59s`, `30m`, `1h 30m`, `1d 0h 0m`, as Codex's terminal counts a goal's time.
fn elapsed(seconds: i64) -> String {
    let seconds = seconds.max(0);
    let (minutes, hours) = (seconds / 60, seconds / 3600);
    match (seconds, minutes % 60) {
        (0..60, _) => format!("{seconds}s"),
        (60..3600, _) => format!("{minutes}m"),
        _ if hours >= 24 => format!("{}d {}h {}m", hours / 24, hours % 24, minutes % 60),
        (_, 0) => format!("{hours}h"),
        (_, rest) => format!("{hours}h {rest}m"),
    }
}

/// `950`, `12.5K`, `1.25M`, as Codex's terminal counts tokens.
fn compact_tokens(value: i64) -> String {
    let value = value.max(0);
    if value < 1_000 {
        return value.to_string();
    }
    let value = value as f64;
    let (scaled, suffix) = [(1e12, "T"), (1e9, "B"), (1e6, "M")]
        .into_iter()
        .find(|(unit, _)| value >= unit * 0.9995)
        .map_or((value / 1e3, "K"), |(unit, suffix)| (value / unit, suffix));
    let decimals = if scaled < 10.0 {
        2
    } else if scaled < 100.0 {
        1
    } else {
        0
    };
    let mut formatted = format!("{scaled:.decimals$}");
    if formatted.contains('.') {
        formatted = formatted
            .trim_end_matches('0')
            .trim_end_matches('.')
            .to_owned();
    }
    formatted + suffix
}

fn notice(level: &str, message: String, kind: &str, fields: Value) -> Value {
    let mut message_text = json!({"kind":format!("codex.command.{kind}")});
    if fields.is_object() {
        message_text["params"] = fields;
    }
    json!({"type":"notification","level":level,"message":message,"messageText":message_text})
}

pub(super) async fn prompts(home: Option<std::path::PathBuf>) -> Vec<Value> {
    let Some(home) = home else { return Vec::new() };
    stoa_text::spawn_blocking(move || {
        let Ok(entries) = std::fs::read_dir(home.join("prompts")) else {
            return Vec::new();
        };
        entries
            .flatten()
            .filter_map(|entry| {
                if !entry.file_type().ok()?.is_file() {
                    return None;
                }
                let file = entry.file_name();
                let name = file.to_str()?.strip_suffix(".md")?.trim();
                if name.is_empty() {
                    return None;
                }
                let content = std::fs::read_to_string(entry.path()).ok()?;
                let (header, _) = front_matter(&content);
                let description = header
                    .get("description")
                    .copied()
                    .unwrap_or("Custom prompt");
                let hint = header
                    .get("argument-hint")
                    .or_else(|| header.get("argument_hint"));
                Some(
                    json!({"name":format!("prompts:{name}"),"description":description,
                "argumentHint":hint.copied().unwrap_or_default(),"kind":"command"}),
                )
            })
            .collect()
    })
    .await
    .unwrap_or_default()
}

pub(super) async fn prompt_input(
    home: Option<std::path::PathBuf>,
    name: &str,
    args: &str,
) -> Option<Vec<Value>> {
    let home = home?;
    let name = name.strip_prefix("prompts:")?;
    if name.is_empty() || name.contains(['/', '\\']) || matches!(name, "." | "..") {
        return None;
    }
    let file = home.join("prompts").join(format!("{name}.md"));
    if !tokio::fs::symlink_metadata(&file).await.ok()?.is_file() {
        return None;
    }
    let content = tokio::fs::read_to_string(&file).await.ok()?;
    let (_, body) = front_matter(&content);
    Some(vec![
        json!({"type":"text","text":expand(body,args),"text_elements":[]}),
    ])
}

fn front_matter(raw: &str) -> (std::collections::HashMap<&str, &str>, &str) {
    let mut lines = raw.split_inclusive('\n');
    if lines.next().is_none_or(|line| line.trim() != "---") {
        return (Default::default(), raw);
    }
    let mut header = std::collections::HashMap::new();
    let mut offset = raw.split_inclusive('\n').next().map_or(0, str::len);
    for line in lines {
        offset += line.len();
        let line = line.trim();
        if line == "---" {
            return (header, &raw[offset..]);
        }
        if line.starts_with('#') {
            continue;
        }
        if let Some((key, value)) = line.split_once(':') {
            let key = key.trim();
            let value = value
                .trim()
                .trim_start_matches(['\'', '"'])
                .trim_end_matches(['\'', '"']);
            if !key.is_empty() && !value.is_empty() {
                header.insert(key, value);
            }
        }
    }
    (Default::default(), raw)
}

fn expand(body: &str, args: &str) -> String {
    let args = args.trim();
    let mut named = std::collections::HashMap::new();
    let mut positional = Vec::new();
    for token in tokenize(args) {
        if let Some((key, value)) = token.split_once('=')
            && !key.is_empty()
        {
            named.insert(key.to_owned(), value.to_owned());
        } else {
            positional.push(token);
        }
    }
    let mut keys = named.keys().collect::<Vec<_>>();
    keys.sort_by_key(|key| std::cmp::Reverse(key.len()));
    let mut placeholders = vec![String::from(r"\$"), "ARGUMENTS".into(), "[1-9]".into()];
    placeholders.extend(
        keys.into_iter()
            .map(|key| format!(r"{}\b", regex::escape(key))),
    );
    let Ok(pattern) = regex::Regex::new(&format!(r"\$({})", placeholders.join("|"))) else {
        return body.into();
    };
    pattern
        .replace_all(body, |parts: &regex::Captures<'_>| match &parts[1] {
            "$" => "$".to_owned(),
            "ARGUMENTS" => args.to_owned(),
            key => {
                if let Some(index) = key
                    .parse::<usize>()
                    .ok()
                    .filter(|index| (1..=9).contains(index))
                {
                    positional.get(index - 1).cloned().unwrap_or_default()
                } else {
                    named.get(key).cloned().unwrap_or_else(|| parts[0].into())
                }
            }
        })
        .into_owned()
}

fn tokenize(args: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut quote = None;
    let mut chars = args.chars().peekable();
    while let Some(ch) = chars.next() {
        if let Some(delimiter) = quote {
            if ch == delimiter {
                quote = None;
            } else if ch == '\\'
                && let Some(next) = chars.peek().copied()
                && (next == delimiter || matches!(next, '\\' | 'n' | 't'))
            {
                chars.next();
                current.push(match next {
                    'n' => '\n',
                    't' => '\t',
                    symbol => symbol,
                });
            } else {
                current.push(ch);
            }
        } else if matches!(ch, '\'' | '"') {
            quote = Some(ch);
        } else if ch.is_whitespace() {
            if !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
            }
        } else {
            current.push(ch);
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_inventory_follows_the_connected_cli_and_an_explicit_goal_has_user_origin() {
        assert!(
            Skills::default()
                .inventory(Vec::new())
                .iter()
                .any(|command| command["name"] == "goal")
        );
        let pause = Command::new("goal", "pause", "thread").unwrap();
        assert_eq!(pause.operation, "thread/goal/set");
        assert_eq!(pause.params["origin"], "user");
        assert_eq!(pause.params["status"], "paused");
        let show = Command::new("goal", "", "thread").unwrap();
        assert_eq!(show.operation, "thread/goal/get");
    }

    #[test]
    fn terminal_commands_stay_out_of_the_conversation_and_review_and_shell_run_natively() {
        assert!(terminal_only("status", "").unwrap().starts_with("/status"));
        assert!(
            terminal_only("goal", "edit")
                .unwrap()
                .starts_with("/goal edit")
        );
        for kept in [
            "init",
            "compact",
            "goal",
            "review",
            "clear",
            "prompts:fix",
            "my-skill",
        ] {
            assert!(terminal_only(kept, "").is_none(), "{kept}");
        }
        let review = Command::new("review", "", "thread").unwrap();
        assert_eq!(review.operation, "review/start");
        assert_eq!(
            review.params["target"],
            json!({"type":"uncommittedChanges"})
        );
        let custom = Command::new("review", "check the API", "thread").unwrap();
        assert_eq!(custom.params["target"]["instructions"], "check the API");
        let shell = Command::shell(" ls -1 ", "thread");
        assert_eq!(shell.operation, "thread/shellCommand");
        assert_eq!(shell.params, json!({"threadId":"thread","command":"ls -1"}));
        let bare = Command::shell("", "thread");
        assert!(bare.operation.is_empty());
        assert_eq!(
            bare.notice.unwrap()["messageText"]["kind"],
            "codex.command.shellUsage"
        );
    }

    #[test]
    fn a_bare_goal_shows_the_goal_as_codexs_terminal_does() {
        let shown = goal_notice(&json!({
            "objective":"Ship it","status":"active","timeUsedSeconds":5400,
            "tokensUsed":12_500,"tokenBudget":50_000,
        }));
        assert_eq!(
            shown["message"],
            "Goal\nStatus: active\nObjective: Ship it\nTime used: 1h 30m\nTokens used: 12.5K\nToken budget: 50K\n\nCommands: /goal pause, /goal clear"
        );
        assert_eq!(shown["messageText"]["kind"], "codex.command.goalShown");
        assert_eq!(shown["messageText"]["params"]["budget"], "50K");
        let none = goal_notice(&Value::Null);
        assert_eq!(none["messageText"]["kind"], "codex.command.goalUsage");
        assert_eq!(
            [59, 60, 7200, 86_400].map(elapsed),
            ["59s", "1m", "2h", "1d 0h 0m"]
        );
        assert_eq!(
            [950, 1_000, 4_000, 999_499, 999_500, 1_250_000].map(compact_tokens),
            ["950", "1K", "4K", "999K", "1M", "1.25M"]
        );
    }
    #[test]
    fn custom_prompt_expansion_leaves_inserted_dollar_signs_literal() {
        let (header, body) = front_matter(
            "---\ndescription: 'My prompt'\n---\nWork on $1 and $FILE. $$ stays literal. $ARGUMENTS",
        );
        assert_eq!(header["description"], "My prompt");
        assert_eq!(
            expand(body, r#""two steps" FILE="$1""#),
            "Work on two steps and $1. $ stays literal. \"two steps\" FILE=\"$1\""
        );
    }
}
