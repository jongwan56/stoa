//! Approval and input callbacks initiated by Codex app-server.
use crate::error::{DaemonError, DaemonResult};
use serde_json::{Map, Value, json};

pub(super) struct Permission {
    pub id: Value,
    pub turn: Option<String>,
    method: String,
    item: String,
    request: Value,
    kind: Kind,
}

enum Kind {
    /// A command, a file change, extra permissions or an MCP approval: the terminal's choices,
    /// each with the result it answers.
    Approval(Vec<Choice>),
    Questions(Vec<Question>),
    Elicitation,
    Unsupported,
}

/// One of the terminal's choices for an approval and the result that answers it.
struct Choice {
    id: String,
    behavior: &'static str,
    result: Value,
}

struct Question {
    id: String,
    header: String,
    options: Vec<Value>,
    prompt: String,
    multiselect: bool,
    other: bool,
    secret: bool,
}

impl Permission {
    pub(super) fn read(id: Value, method: &str, params: &Value) -> Self {
        let item = string(params, "itemId").map_or_else(|| id.to_string(), str::to_owned);
        let key = string(params, "approvalId").unwrap_or(&item);
        let mut request = json!({
            "id":format!("permission-{key}"), "provider":"codex",
            "metadata":{"itemId":item,"threadId":params["threadId"],"turnId":params["turnId"]},
        });
        if let Some(reason) = string(params, "reason") {
            request["description"] = json!(reason);
        }
        let kind = match method {
            "item/commandExecution/requestApproval" => {
                request["name"] = json!("CodexBash");
                request["kind"] = json!("tool");
                request["title"] = string(params, "command").map_or_else(
                    || json!("Run command"),
                    |command| json!(format!("Run command: {command}")),
                );
                request["titleText"] = string(params, "command").map_or_else(
                    || json!({"kind":"codex.runCommand"}),
                    |command| {
                        json!({
                            "kind":"codex.runCommandOf","params":{"command":command},
                        })
                    },
                );
                request["input"] = json!({"command":params["command"],"cwd":params["cwd"]});
                request["detail"] = crate::agent_runtime::codex_events::shell_detail(params);
                Kind::Approval(offer(&mut request, command_choices(params)))
            }
            "item/fileChange/requestApproval" => {
                request["name"] = json!("CodexFileChange");
                request["kind"] = json!("tool");
                request["title"] = json!("Apply file changes");
                request["titleText"] = json!({"kind":"codex.applyFileChanges"});
                request["detail"] =
                    json!({"type":"unknown","input":{"reason":params["reason"]},"output":null});
                Kind::Approval(offer(&mut request, file_choices()))
            }
            "item/permissions/requestApproval" => {
                request["name"] = json!("CodexPermissions");
                request["kind"] = json!("tool");
                request["title"] = json!("Grant permissions");
                request["titleText"] = json!({"kind":"codex.grantPermissions"});
                request["input"] = json!({"permissions":params["permissions"],"cwd":params["cwd"]});
                request["detail"] =
                    json!({"type":"unknown","input":params["permissions"],"output":null});
                Kind::Approval(offer(
                    &mut request,
                    permission_choices(&params["permissions"]),
                ))
            }
            "item/tool/requestUserInput" => {
                let questions = params["questions"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Question::read)
                    .collect::<Vec<_>>();
                request["name"] = json!("request_user_input");
                request["kind"] = json!("question");
                request["title"] = json!("Question");
                request["detail"] =
                    json!({"type":"plain_text","text":question_text(&questions),"icon":"brain"});
                let encoded = questions.iter().map(Question::project).collect::<Vec<_>>();
                request["input"] = json!({"questions":encoded});
                request["metadata"]["questions"] = json!(encoded);
                Kind::Questions(questions)
            }
            "mcpServer/elicitation/request"
                if matches!(params["mode"].as_str(), Some("form" | "openai/form"))
                    && params["requestedSchema"]["required"]
                        .as_array()
                        .is_none_or(Vec::is_empty) =>
            {
                let server = string(params, "serverName").unwrap_or("MCP");
                request["id"] = json!(format!("permission-{id}"));
                request["name"] = json!("CodexMcpElicitation");
                request["kind"] = json!("tool");
                request["title"] = json!(format!("MCP approval: {server}"));
                request["titleText"] =
                    json!({"kind":"codex.mcpApproval","params":{"server":server}});
                if let Some(description) = string(params, "message") {
                    request["description"] = json!(description);
                }
                request["input"] =
                    json!({"mode":params["mode"],"requestedSchema":params["requestedSchema"]});
                if params["mode"] == "form" && asks_nothing(&params["requestedSchema"]) {
                    Kind::Approval(offer(&mut request, mcp_choices(&params["_meta"])))
                } else {
                    Kind::Elicitation
                }
            }
            _ => {
                request["id"] = json!(format!("permission-{id}"));
                request["name"] = json!(method);
                request["kind"] = json!("unsupported");
                request["title"] = json!(format!("Unsupported request: {method}"));
                request["actions"] = json!([{"id":"decline","label":"Decline","behavior":"deny","variant":"danger"}]);
                let raw = serde_json::to_string_pretty(params).unwrap_or_default();
                let end = raw.floor_char_boundary(raw.len().min(8 * 1024));
                request["detail"] = json!({"type":"plain_text","text":&raw[..end]});
                if end < raw.len() {
                    request["metadata"]["truncated"] = json!(true);
                }
                Kind::Unsupported
            }
        };
        Self {
            id,
            turn: string(params, "turnId").map(str::to_owned),
            method: method.into(),
            item,
            request,
            kind,
        }
    }

    pub(super) fn key(&self) -> &str {
        self.request["id"].as_str().expect("permission identifier")
    }

    pub(super) fn offered(&self) -> Value {
        let mut event = json!({"type":"permission_requested","request":self.request});
        if let Some(turn) = &self.turn {
            event["turnId"] = json!(turn);
        }
        event
    }

    pub(super) fn question_started(&self) -> Option<Value> {
        let Kind::Questions(questions) = &self.kind else {
            return None;
        };
        Some(self.question_row(questions, "running", None, Value::Null))
    }

    pub(super) fn answer(&self, verdict: &Value) -> DaemonResult<(Value, Value, Option<Value>)> {
        let decision = match verdict["behavior"].as_str() {
            Some("allow") => "accept",
            Some("deny") if verdict["interrupt"] == true => "cancel",
            Some("deny") => "decline",
            _ => {
                return Err(DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.approvals.invalidResponse"
                )));
            }
        };
        let mut resolution = verdict.clone();
        let mut row = None;
        let result = match &self.kind {
            Kind::Approval(choices) => {
                let chosen = verdict["selectedActionId"].as_str().and_then(|id| {
                    choices
                        .iter()
                        .find(|choice| choice.id == id && choice.behavior == verdict["behavior"])
                });
                match chosen {
                    Some(choice) => choice.result.clone(),
                    // A message sent into the waiting turn goes on without the call.
                    None if decision == "decline" && verdict["interrupt"] == false => {
                        self.declined()
                    }
                    // An answer that names none of the choices is the terminal's first Yes, or
                    // its "No, and tell Codex what to do differently" where it offers one.
                    None => choices
                        .iter()
                        .find(|choice| {
                            choice.behavior == verdict["behavior"]
                                && (decision == "accept" || choice.id == "cancel")
                        })
                        .or_else(|| {
                            choices
                                .iter()
                                .find(|choice| choice.behavior == verdict["behavior"])
                        })
                        .map_or_else(|| self.declined(), |choice| choice.result.clone()),
                }
            }
            Kind::Elicitation => {
                json!({"action":decision,"content":if decision == "accept" {json!({})} else {Value::Null},"_meta":null})
            }
            Kind::Questions(questions) => {
                let answers = if decision == "accept" {
                    question_answers(questions, &verdict["updatedInput"]["answers"])
                } else {
                    Map::new()
                };
                let status = match decision {
                    "accept" => "completed",
                    "cancel" => "canceled",
                    _ => "failed",
                };
                let error = if status == "failed" {
                    json!({"message":verdict["message"].as_str().unwrap_or("Question dismissed")})
                } else {
                    Value::Null
                };
                row = Some(self.question_row(questions, status, Some(&answers), error));
                json!({"answers":answers})
            }
            Kind::Unsupported => {
                resolution["behavior"] = json!("deny");
                resolution
                    .as_object_mut()
                    .expect("verdict object")
                    .remove("updatedInput");
                resolution
                    .as_object_mut()
                    .expect("verdict object")
                    .remove("updatedPermissions");
                match self.method.as_str() {
                    "item/tool/call" => {
                        json!({"contentItems":[{"type":"inputText","text":"The user declined this tool call."}],"success":false})
                    }
                    "mcpServer/elicitation/request" => {
                        json!({"action":"decline","content":null,"_meta":null})
                    }
                    "applyPatchApproval" | "execCommandApproval" => json!({"decision":"denied"}),
                    method => {
                        return Ok((
                            json!({"id":self.id,"error":{"code":-32601,
                                "message":format!("The user declined {method}, which this client cannot answer."),
                            }}),
                            resolution,
                            None,
                        ));
                    }
                }
            }
        };
        Ok((json!({"id":self.id,"result":result}), resolution, row))
    }

    /// The answer that lets the turn go on without what was asked.
    fn declined(&self) -> Value {
        match self.method.as_str() {
            "item/permissions/requestApproval" => json!({"permissions":{},"scope":"turn"}),
            "mcpServer/elicitation/request" => {
                json!({"action":"decline","content":null,"_meta":null})
            }
            _ => json!({"decision":"decline"}),
        }
    }

    fn question_row(
        &self,
        questions: &[Question],
        status: &str,
        answers: Option<&Map<String, Value>>,
        error: Value,
    ) -> Value {
        let mut text = question_text(questions);
        if let Some(answers) = answers.filter(|answers| !answers.is_empty()) {
            text.push_str("\n\nAnswers:\n");
            for (id, answer) in answers {
                text.push_str(id);
                text.push_str(": ");
                text.push_str(
                    &answer["answers"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(", "),
                );
                text.push('\n');
            }
        }
        let mut event = json!({"type":"timeline","item":{
            "type":"tool_call","callId":self.item,"status":status,"name":"request_user_input",
            "detail":{"type":"plain_text","text":text.trim_end(),"icon":"brain"},"error":error,
        }});
        if let Some(turn) = &self.turn {
            event["turnId"] = json!(turn);
        }
        event
    }
}

impl Question {
    fn read(input: &Value) -> Option<Self> {
        let options = input["options"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|option| string(option, "label").is_some())
            .cloned()
            .collect();
        Some(Self {
            id: string(input, "id")?.into(),
            header: string(input, "header")?.into(),
            options,
            prompt: string(input, "question")?.into(),
            multiselect: input["multiSelect"] == true,
            other: input["isOther"] == true,
            secret: input["isSecret"] == true,
        })
    }

    fn project(&self) -> Value {
        json!({"id":self.id,"header": self.header,"question":self.prompt,"options":self.options,
            "multiSelect":self.multiselect,"isOther":self.other,"isSecret":self.secret})
    }
}

/// Offers `choices` on the request's card, in the terminal's words.
fn offer(request: &mut Value, choices: Vec<(Value, Choice)>) -> Vec<Choice> {
    let (actions, choices): (Vec<_>, Vec<_>) = choices.into_iter().unzip();
    request["actions"] = json!(actions);
    choices
}

/// A choice as the card shows it and the result it answers with.
fn choice(
    id: &str,
    behavior: &'static str,
    label: &str,
    words: Value,
    result: Value,
) -> (Value, Choice) {
    let mut action = json!({"id":id,"label":label,"labelText":words,"behavior":behavior});
    if id == "cancel" {
        action["variant"] = json!("danger");
    } else if matches!(id, "accept" | "grantForTurn") {
        action["variant"] = json!("primary");
    }
    (
        action,
        Choice {
            id: id.into(),
            behavior,
            result,
        },
    )
}

/**
 * The terminal's choices for running a command: the decisions the request lists, or those it
 * would list when it lists none, each worded as the terminal words it for this request.
 */
fn command_choices(params: &Value) -> Vec<(Value, Choice)> {
    let network = !params["networkApprovalContext"].is_null();
    let extra = !params["additionalPermissions"].is_null();
    let decisions = params["availableDecisions"]
        .as_array()
        .cloned()
        .unwrap_or_else(|| default_decisions(params, network, extra));
    let decision = |result: &Value| json!({"decision":result});
    decisions
        .iter()
        .filter_map(|offered| {
            if let Some(name) = offered.as_str() {
                let (behavior, label, kind) = match name {
                    "accept" if network => ("allow", "Yes, just this once", "acceptOnce"),
                    "accept" => ("allow", "Yes, proceed", "accept"),
                    "acceptForSession" if network => (
                        "allow",
                        "Yes, and allow this host for this conversation",
                        "acceptHostForSession",
                    ),
                    "acceptForSession" if extra => (
                        "allow",
                        "Yes, and allow these permissions for this session",
                        "acceptPermissionsForSession",
                    ),
                    "acceptForSession" => (
                        "allow",
                        "Yes, and don't ask again for this command in this session",
                        "acceptCommandForSession",
                    ),
                    "decline" => ("deny", "No, continue without running it", "decline"),
                    "cancel" => (
                        "deny",
                        "No, and tell Codex what to do differently",
                        "cancel",
                    ),
                    _ => return None,
                };
                let words = json!({"kind":format!("codex.approval.{kind}")});
                return Some(choice(name, behavior, label, words, decision(offered)));
            }
            if let Some(amendment) =
                offered["acceptWithExecpolicyAmendment"]["execpolicy_amendment"].as_array()
            {
                let prefix = command_line(amendment);
                if prefix.contains(['\n', '\r']) {
                    return None;
                }
                return Some(choice(
                    "acceptWithExecpolicyAmendment",
                    "allow",
                    &format!("Yes, and don't ask again for commands that start with `{prefix}`"),
                    json!({"kind":"codex.approval.acceptPrefix","params":{"prefix":prefix}}),
                    decision(offered),
                ));
            }
            let amendment = &offered["applyNetworkPolicyAmendment"]["network_policy_amendment"];
            let (behavior, label, kind) = match amendment["action"].as_str()? {
                "allow" => (
                    "allow",
                    "Yes, and allow this host in the future",
                    "allowHost",
                ),
                "deny" => ("deny", "No, and block this host in the future", "blockHost"),
                _ => return None,
            };
            Some(choice(
                &format!(
                    "applyNetworkPolicyAmendment-{}",
                    amendment["action"].as_str()?
                ),
                behavior,
                label,
                json!({"kind":format!("codex.approval.{kind}")}),
                decision(offered),
            ))
        })
        .collect()
}

/// The decisions the terminal offers a command when the request lists none.
fn default_decisions(params: &Value, network: bool, extra: bool) -> Vec<Value> {
    if network {
        let mut decisions = vec![json!("accept"), json!("acceptForSession")];
        if let Some(allow) = params["proposedNetworkPolicyAmendments"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|amendment| amendment["action"] == "allow")
        {
            decisions
                .push(json!({"applyNetworkPolicyAmendment":{"network_policy_amendment":allow}}));
        }
        decisions.push(json!("cancel"));
        return decisions;
    }
    if extra {
        return vec![json!("accept"), json!("cancel")];
    }
    let mut decisions = vec![json!("accept")];
    if let Some(prefix) = params["proposedExecpolicyAmendment"]
        .as_array()
        .filter(|prefix| !prefix.is_empty())
    {
        decisions.push(json!({"acceptWithExecpolicyAmendment":{"execpolicy_amendment":prefix}}));
    }
    decisions.push(json!("cancel"));
    decisions
}

/// The terminal's choices for applying file changes.
fn file_choices() -> Vec<(Value, Choice)> {
    [
        ("accept", "allow", "Yes, proceed"),
        (
            "acceptForSession",
            "allow",
            "Yes, and don't ask again for these files",
        ),
        (
            "cancel",
            "deny",
            "No, and tell Codex what to do differently",
        ),
    ]
    .into_iter()
    .map(|(id, behavior, label)| {
        let kind = if id == "acceptForSession" {
            "acceptFilesForSession"
        } else {
            id
        };
        choice(
            id,
            behavior,
            label,
            json!({"kind":format!("codex.approval.{kind}")}),
            json!({"decision":id}),
        )
    })
    .collect()
}

/// The terminal's choices for extra permissions: the ones asked for, for a scope, or none.
fn permission_choices(asked: &Value) -> Vec<(Value, Choice)> {
    let granted = asked
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(_, permission)| !permission.is_null())
        .map(|(name, permission)| (name.clone(), permission.clone()))
        .collect::<Map<_, _>>();
    [
        (
            "grantForTurn",
            "Yes, grant these permissions for this turn",
            "turn",
            false,
        ),
        (
            "grantForTurnWithStrictAutoReview",
            "Yes, grant for this turn with strict auto review",
            "turn",
            true,
        ),
        (
            "grantForSession",
            "Yes, grant these permissions for this session",
            "session",
            false,
        ),
    ]
    .into_iter()
    .map(|(id, label, scope, strict)| {
        let mut result = json!({"permissions":granted,"scope":scope});
        if strict {
            result["strictAutoReview"] = json!(true);
        }
        choice(
            id,
            "allow",
            label,
            json!({"kind":format!("codex.approval.{id}")}),
            result,
        )
    })
    .chain(std::iter::once(choice(
        "deny",
        "deny",
        "No, continue without permissions",
        json!({"kind":"codex.approval.continueWithoutPermissions"}),
        json!({"permissions":{},"scope":"turn"}),
    )))
    .collect()
}

/// An MCP form that asks for nothing but consent, which the terminal shows as an approval.
fn asks_nothing(schema: &Value) -> bool {
    schema.is_null()
        || (schema["type"] == "object"
            && schema["properties"].as_object().is_some_and(Map::is_empty))
}

/**
 * The terminal's choices for an MCP approval: allow, allow for the session or always where the
 * server lets it remember, and cancel the tool call, or deny or cancel another request.
 */
fn mcp_choices(meta: &Value) -> Vec<(Value, Choice)> {
    let tool = meta["codex_approval_kind"] == "mcp_tool_call";
    let remembers = |mode: &str| match &meta["persist"] {
        Value::String(persist) => persist == mode,
        Value::Array(modes) => modes.iter().any(|persist| persist == mode),
        _ => false,
    };
    let answer = |action: &str, meta: Value| json!({"action":action,"content":null,"_meta":meta});
    let described = |(mut action, choice): (Value, Choice), said: &str, kind: &str| {
        action["description"] = json!(said);
        action["descriptionText"] = json!({"kind":format!("codex.approval.mcp.{kind}")});
        (action, choice)
    };
    let (what, kind) = if tool {
        ("Run the tool", "tool")
    } else {
        ("Allow this request", "request")
    };
    let mut choices = vec![described(
        choice(
            "accept",
            "allow",
            "Allow",
            json!({"kind":"codex.approval.mcp.allow"}),
            answer("accept", Value::Null),
        ),
        &format!("{what} and continue"),
        &format!("{kind}Allow"),
    )];
    for (mode, id, label, remembered) in [
        (
            "session",
            "acceptForSession",
            "Allow for this session",
            "for this session",
        ),
        (
            "always",
            "acceptAlways",
            "Always allow",
            if tool {
                "for future tool calls"
            } else {
                "for future requests"
            },
        ),
    ] {
        if remembers(mode) {
            choices.push(described(
                choice(
                    id,
                    "allow",
                    label,
                    json!({"kind":format!("codex.approval.mcp.{id}")}),
                    answer("accept", json!({"persist":mode})),
                ),
                &format!("{what} and remember this choice {remembered}"),
                &format!(
                    "{kind}{}",
                    if mode == "session" {
                        "Session"
                    } else {
                        "Always"
                    }
                ),
            ));
        }
    }
    if tool {
        choices.push(described(
            choice(
                "cancel",
                "deny",
                "Cancel",
                json!({"kind":"codex.approval.mcp.cancel"}),
                answer(
                    "cancel",
                    json!({"codex_approval_cancellation_reason":"user"}),
                ),
            ),
            "Cancel this tool call",
            "toolCancel",
        ));
    } else {
        choices.push(described(
            choice(
                "decline",
                "deny",
                "Deny",
                json!({"kind":"codex.approval.mcp.deny"}),
                answer("decline", Value::Null),
            ),
            "Decline this request and continue",
            "requestDeny",
        ));
        choices.push(described(
            choice(
                "cancel",
                "deny",
                "Cancel",
                json!({"kind":"codex.approval.mcp.cancel"}),
                answer("cancel", Value::Null),
            ),
            "Cancel this request",
            "requestCancel",
        ));
    }
    choices
}

/// A command as the terminal writes it: a shell's script as given, other words quoted.
fn command_line(words: &[Value]) -> String {
    let words = words.iter().filter_map(Value::as_str).collect::<Vec<_>>();
    if let [shell, flag, script] = words.as_slice()
        && matches!(shell.rsplit('/').next(), Some("bash" | "sh" | "zsh"))
        && matches!(*flag, "-c" | "-lc")
    {
        return (*script).to_owned();
    }
    words
        .iter()
        .map(|word| {
            let plain = !word.is_empty()
                && word
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || "_@%+=:,./-".contains(c));
            if plain {
                (*word).to_owned()
            } else {
                format!("'{}'", word.replace('\'', "'\"'\"'"))
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn question_text(questions: &[Question]) -> String {
    questions
        .iter()
        .map(|question| {
            let options = question
                .options
                .iter()
                .filter_map(|option| string(option, "label"))
                .collect::<Vec<_>>();
            let mut text = format!("{}: {}", question.header, question.prompt);
            if !options.is_empty() {
                text.push_str("\nOptions: ");
                text.push_str(&options.join(", "));
            }
            text
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn question_answers(questions: &[Question], input: &Value) -> Map<String, Value> {
    let mut answers = Map::new();
    for question in questions {
        let Some(answer) = string(input, &question.header) else {
            continue;
        };
        let parts = if question.multiselect {
            answer
                .split(',')
                .map(str::trim)
                .filter(|answer| !answer.is_empty())
                .collect::<Vec<_>>()
        } else {
            vec![answer]
        };
        if !parts.is_empty() {
            answers.insert(question.id.clone(), json!({"answers":parts}));
        }
    }
    if answers.is_empty() {
        for question in questions {
            if let Some(first) = question
                .options
                .first()
                .and_then(|option| string(option, "label"))
            {
                answers.insert(question.id.clone(), json!({"answers":[first]}));
            }
        }
    }
    answers
}

fn string<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value[key]
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn questions_use_native_ids_for_the_users_answers() {
        let request = Permission::read(
            json!(42),
            "item/tool/requestUserInput",
            &json!({
                "itemId":"item","turnId":"turn","questions":[{"id":"choice","header":"Choices","question":"Pick any","multiSelect":true}],
            }),
        );
        let answer = json!({"behavior":"allow","updatedInput":{"answers":{"Choices":"one, two"}}});
        let (native, resolution, row) = request.answer(&answer).unwrap();
        assert_eq!(
            native,
            json!({"id":42,"result":{"answers":{"choice":{"answers":["one","two"]}}}})
        );
        assert_eq!(resolution, answer);
        assert_eq!(row.unwrap()["item"]["status"], "completed");
    }

    #[test]
    fn denying_an_approval_answers_like_the_terminals_no() {
        let decision = |method: &str, params: Value, verdict: Value| {
            let request = Permission::read(json!(1), method, &params);
            request.answer(&verdict).unwrap().0["result"]["decision"].clone()
        };
        let command = "item/commandExecution/requestApproval";
        let offered = json!({"command":"touch x","availableDecisions":["accept","cancel"]});
        let deny = json!({"behavior":"deny","selectedActionId":"deny"});
        assert_eq!(decision(command, offered.clone(), deny.clone()), "cancel");
        assert_eq!(
            decision("item/fileChange/requestApproval", json!({}), deny.clone()),
            "cancel"
        );
        let decline_only = json!({"command":"x","availableDecisions":["accept","decline"]});
        assert_eq!(decision(command, decline_only, deny), "decline");
        let steered = json!({"behavior":"deny","interrupt":false});
        assert_eq!(decision(command, offered.clone(), steered), "decline");
        assert_eq!(
            decision(command, offered, json!({"behavior":"allow"})),
            "accept"
        );
    }

    #[test]
    fn an_unsupported_request_cannot_receive_an_approval() {
        let request = Permission::read(json!(7), "item/tool/call", &json!({}));
        assert_eq!(request.offered()["request"]["kind"], "unsupported");
        let (native, resolution, _) = request.answer(&json!({"behavior":"allow"})).unwrap();
        assert_eq!(native["result"]["success"], false);
        assert_eq!(resolution["behavior"], "deny");
    }

    fn labels(request: &Permission) -> Vec<String> {
        request.request["actions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|action| action["label"].as_str().unwrap().to_owned())
            .collect()
    }

    #[test]
    fn a_command_offers_every_decision_the_request_lists_in_the_terminals_words() {
        let amendment = json!({"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["touch","approve me.txt"]}});
        let request = Permission::read(
            json!(3),
            "item/commandExecution/requestApproval",
            &json!({"command":"touch 'approve me.txt'",
                "availableDecisions":["accept",amendment,"acceptForSession","decline","cancel"]}),
        );
        assert_eq!(
            labels(&request),
            [
                "Yes, proceed",
                "Yes, and don't ask again for commands that start with `touch 'approve me.txt'`",
                "Yes, and don't ask again for this command in this session",
                "No, continue without running it",
                "No, and tell Codex what to do differently",
            ]
        );
        let answer = |id: &str, behavior: &str| {
            request
                .answer(&json!({"behavior":behavior,"selectedActionId":id}))
                .unwrap()
                .0["result"]
                .clone()
        };
        assert_eq!(
            answer("acceptWithExecpolicyAmendment", "allow"),
            json!({"decision":amendment})
        );
        assert_eq!(answer("decline", "deny"), json!({"decision":"decline"}));
        assert_eq!(answer("cancel", "deny"), json!({"decision":"cancel"}));
    }

    #[test]
    fn a_request_without_decisions_offers_what_the_terminal_would() {
        let request = Permission::read(
            json!(4),
            "item/commandExecution/requestApproval",
            &json!({"command":"curl example.com","networkApprovalContext":{"host":"example.com","protocol":"https"},
                "proposedNetworkPolicyAmendments":[{"host":"example.com","action":"allow"}]}),
        );
        assert_eq!(
            labels(&request),
            [
                "Yes, just this once",
                "Yes, and allow this host for this conversation",
                "Yes, and allow this host in the future",
                "No, and tell Codex what to do differently",
            ]
        );
        let files = Permission::read(json!(5), "item/fileChange/requestApproval", &json!({}));
        assert_eq!(
            labels(&files),
            [
                "Yes, proceed",
                "Yes, and don't ask again for these files",
                "No, and tell Codex what to do differently",
            ]
        );
    }

    #[test]
    fn permissions_are_granted_for_the_scope_chosen() {
        let asked = json!({"network":{"enabled":true},"fileSystem":null});
        let request = Permission::read(
            json!(6),
            "item/permissions/requestApproval",
            &json!({"cwd":"/w","reason":"install","permissions":asked}),
        );
        assert_eq!(request.offered()["request"]["kind"], "tool");
        let answer = |id: &str, behavior: &str| {
            request
                .answer(&json!({"behavior":behavior,"selectedActionId":id}))
                .unwrap()
                .0["result"]
                .clone()
        };
        assert_eq!(
            answer("grantForSession", "allow"),
            json!({"permissions":{"network":{"enabled":true}},"scope":"session"})
        );
        assert_eq!(
            answer("grantForTurnWithStrictAutoReview", "allow")["strictAutoReview"],
            true
        );
        assert_eq!(
            answer("deny", "deny"),
            json!({"permissions":{},"scope":"turn"})
        );
    }

    #[test]
    fn an_mcp_approval_offers_what_the_server_lets_it_remember() {
        let request = Permission::read(
            json!(8),
            "mcpServer/elicitation/request",
            &json!({"serverName":"docs","mode":"form","message":"Run search?",
                "requestedSchema":{"type":"object","properties":{}},
                "_meta":{"codex_approval_kind":"mcp_tool_call","persist":["session","always"]}}),
        );
        assert_eq!(
            labels(&request),
            ["Allow", "Allow for this session", "Always allow", "Cancel"]
        );
        let answer = |id: &str, behavior: &str| {
            request
                .answer(&json!({"behavior":behavior,"selectedActionId":id}))
                .unwrap()
                .0["result"]
                .clone()
        };
        assert_eq!(
            answer("acceptAlways", "allow"),
            json!({"action":"accept","content":null,"_meta":{"persist":"always"}})
        );
        assert_eq!(
            answer("cancel", "deny")["_meta"],
            json!({"codex_approval_cancellation_reason":"user"})
        );
    }
}
