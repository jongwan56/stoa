//! ACP `elicitation/create` form parsing, answer encoding, and `ask_question` fallback helpers.
use crate::error::{DaemonError, DaemonResult};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};

const RAW_LIMIT: usize = 8 * 1024;

pub(super) enum Elicitation {
    Form(ElicitationForm),
    Unsupported {
        reason: String,
        description: Option<String>,
        raw: String,
        truncated: bool,
    },
}

pub(super) struct ElicitationForm {
    message: Option<String>,
    tool_call_id: Option<String>,
    antigravity_questions: bool,
    fields: Vec<Field>,
}

struct Field {
    key: String,
    header: String,
    prompt: String,
    other_key: Option<String>,
    other_placeholder: Option<String>,
    required: bool,
    kind: FieldKind,
}

enum FieldKind {
    SingleChoice(Vec<Choice>),
    MultiChoice(Vec<Choice>),
    Text { placeholder: Option<String> },
    Boolean,
}

struct Choice {
    value: String,
    label: String,
    description: Option<String>,
}

impl ElicitationForm {
    pub(super) fn parse(params: &Value) -> Elicitation {
        let tool_call_id = non_empty(params, "toolCallId").map(str::to_owned);
        let message = non_empty(params, "message").map(str::to_owned);
        let mode = non_empty(params, "mode");
        if let Some(mode) = mode
            && mode != "form"
        {
            return unsupported(
                params,
                message,
                format!("unsupported elicitation mode: {mode}"),
            );
        }

        let Some(schema) = params.get("requestedSchema").and_then(Value::as_object) else {
            return unsupported(params, message, "missing requestedSchema object".into());
        };
        if let Some(ty) = schema.get("type").and_then(Value::as_str)
            && ty != "object"
        {
            return unsupported(
                params,
                message,
                format!("unsupported requestedSchema type: {ty}"),
            );
        }
        let Some(properties) = schema.get("properties").and_then(Value::as_object) else {
            return unsupported(params, message, "missing requestedSchema.properties".into());
        };
        if properties.is_empty() {
            return unsupported(params, message, "empty requestedSchema.properties".into());
        }

        let required_order: Vec<&str> = schema
            .get("required")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        let required: HashSet<&str> = required_order.iter().copied().collect();

        // Pair `<base>_other` free-form string fields with their choice field (e.g. Antigravity's
        // `q1` + `q1_other`).
        let mut paired_other: HashMap<&str, &str> = HashMap::new();
        let mut consumed_other: HashSet<&str> = HashSet::new();
        for (key, prop) in properties {
            let Some(base) = key.strip_suffix("_other") else {
                continue;
            };
            let Some(base_prop) = properties.get(base) else {
                continue;
            };
            if is_choice_property(base_prop) && is_plain_string_property(prop) {
                paired_other.insert(base, key.as_str());
                consumed_other.insert(key.as_str());
            }
        }

        let primary_keys: Vec<&str> = properties
            .keys()
            .map(String::as_str)
            .filter(|key| !consumed_other.contains(key))
            .collect();
        if primary_keys.is_empty() {
            return unsupported(params, message, "no primary elicitation fields".into());
        }

        let numbered_keys: Option<Vec<(usize, &str)>> = primary_keys
            .iter()
            .map(|key| question_index(key).map(|index| (index, *key)))
            .collect();
        let antigravity_questions = numbered_keys.is_some();
        let ordered_keys: Vec<&str> = if let Some(mut numbered) = numbered_keys {
            numbered.sort_by_key(|(index, _)| *index);
            numbered.into_iter().map(|(_, key)| key).collect()
        } else {
            let mut order = Vec::with_capacity(primary_keys.len());
            let mut seen = HashSet::new();
            for key in &required_order {
                if properties.contains_key(*key)
                    && !consumed_other.contains(key)
                    && seen.insert(*key)
                {
                    order.push(*key);
                }
            }
            let mut rest: Vec<&str> = primary_keys
                .into_iter()
                .filter(|key| !seen.contains(key))
                .collect();
            rest.sort_unstable();
            order.extend(rest);
            order
        };

        let single_field = ordered_keys.len() == 1;
        let mut fields = Vec::with_capacity(ordered_keys.len());
        for (position, key) in ordered_keys.into_iter().enumerate() {
            let prop = &properties[key];
            let kind = match parse_field_kind(key, prop) {
                Ok(kind) => kind,
                Err(reason) => return unsupported(params, message, reason),
            };
            let other_key = paired_other.get(key).map(|other| (*other).to_owned());
            let other_placeholder = other_key.as_deref().and_then(|other| {
                if antigravity_questions {
                    // Use Stoa's localized "Other..." placeholder instead of agy's English text.
                    None
                } else {
                    non_empty(&properties[other], "description")
                        .or_else(|| non_empty(&properties[other], "title"))
                        .map(str::to_owned)
                }
            });
            let prompt = non_empty(prop, "title")
                .or_else(|| non_empty(prop, "description"))
                .or_else(|| single_field.then_some(message.as_deref()).flatten())
                .unwrap_or(key)
                .to_owned();
            let header = if let Some(index) = question_index(key) {
                index.to_string()
            } else {
                let candidate = non_empty(prop, "title").unwrap_or(key);
                if candidate.chars().count() <= 24 {
                    candidate.to_owned()
                } else {
                    (position + 1).to_string()
                }
            };
            fields.push(Field {
                key: key.to_owned(),
                header,
                prompt,
                other_key,
                other_placeholder,
                required: required.contains(key),
                kind,
            });
        }

        Elicitation::Form(Self {
            message,
            tool_call_id,
            antigravity_questions,
            fields,
        })
    }

    pub(super) fn tool_call_id(&self) -> Option<&str> {
        self.tool_call_id.as_deref()
    }

    pub(super) fn permission_request(
        &self,
        id: &str,
        provider: &str,
        tool_is_ask_question: bool,
    ) -> Value {
        let name = if self.antigravity_questions || tool_is_ask_question {
            "ask_question"
        } else {
            "elicitation/create"
        };
        let questions: Vec<Value> = self.fields.iter().map(Field::project).collect();
        let title = self
            .fields
            .first()
            .map(|field| field.prompt.as_str())
            .or(self.message.as_deref())
            .unwrap_or("Question");
        let description = self
            .fields
            .first()
            .and_then(|field| field.option_summary())
            .or_else(|| self.message.clone());
        let mut metadata = json!({"elicitation": true});
        if let Some(call_id) = &self.tool_call_id {
            metadata["toolCallId"] = json!(call_id);
        }
        let mut request = json!({
            "id": id,
            "provider": provider,
            "name": name,
            "kind": "question",
            "title": title,
            "input": {
                "questions": questions,
                "structured": true,
            },
            "metadata": metadata,
        });
        if let Some(description) = description {
            request["description"] = json!(description);
        }
        request
    }

    pub(super) fn encode_answer(&self, decision: &Value) -> DaemonResult<(Value, Option<String>)> {
        match decision["behavior"].as_str() {
            Some("deny") => {
                let action = if decision["interrupt"] == true {
                    "cancel"
                } else {
                    "decline"
                };
                Ok((json!({"action": action}), None))
            }
            Some("allow") => {
                let updated = &decision["updatedInput"];
                let responses = updated.get("responses").and_then(Value::as_object);
                let answers = updated.get("answers").and_then(Value::as_object);
                let mut content = Map::new();
                let mut summary_lines = Vec::new();
                for field in &self.fields {
                    let (selected, written) = field.extract_answer(responses, answers);
                    let display =
                        field.write_content(&mut content, &selected, written.as_deref())?;
                    if let Some(display) = display {
                        summary_lines.push(format!("{}: {display}", field.prompt));
                    }
                }
                let summary = (!summary_lines.is_empty()).then(|| summary_lines.join("\n"));
                Ok((
                    json!({"action": "accept", "content": Value::Object(content)}),
                    summary,
                ))
            }
            _ => Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.questions.invalidAnswer"
            ))),
        }
    }
}

impl Field {
    fn project(&self) -> Value {
        let mut out = json!({
            "id": self.key,
            "header": self.header,
            "question": self.prompt,
        });
        match &self.kind {
            FieldKind::SingleChoice(choices) => {
                out["options"] = json!(choices.iter().map(Choice::project).collect::<Vec<_>>());
                out["multiSelect"] = json!(false);
                if self.other_key.is_some() {
                    out["allowOther"] = json!(true);
                }
                if let Some(placeholder) = &self.other_placeholder {
                    out["placeholder"] = json!(placeholder);
                }
            }
            FieldKind::MultiChoice(choices) => {
                out["options"] = json!(choices.iter().map(Choice::project).collect::<Vec<_>>());
                out["multiSelect"] = json!(true);
                if self.other_key.is_some() {
                    out["allowOther"] = json!(true);
                }
                if let Some(placeholder) = &self.other_placeholder {
                    out["placeholder"] = json!(placeholder);
                }
            }
            FieldKind::Text { placeholder } => {
                out["options"] = json!([]);
                out["allowEmpty"] = json!(!self.required);
                if let Some(placeholder) = placeholder {
                    out["placeholder"] = json!(placeholder);
                }
            }
            FieldKind::Boolean => {
                out["options"] = json!([
                    {"label": "Yes", "value": "true"},
                    {"label": "No", "value": "false"},
                ]);
                out["multiSelect"] = json!(false);
            }
        }
        out
    }

    fn option_summary(&self) -> Option<String> {
        let labels: Vec<&str> = match &self.kind {
            FieldKind::SingleChoice(choices) | FieldKind::MultiChoice(choices) => {
                choices.iter().map(|choice| choice.label.as_str()).collect()
            }
            FieldKind::Boolean => vec!["Yes", "No"],
            FieldKind::Text { .. } => Vec::new(),
        };
        (!labels.is_empty()).then(|| labels.join(" / "))
    }

    fn extract_answer(
        &self,
        responses: Option<&Map<String, Value>>,
        answers: Option<&Map<String, Value>>,
    ) -> (Vec<String>, Option<String>) {
        if let Some(entry) = responses
            .and_then(|map| map.get(&self.key).or_else(|| map.get(&self.header)))
            .and_then(Value::as_object)
        {
            let selected = entry
                .get("selected")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect::<Vec<_>>();
            let written = entry
                .get("written")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_owned);
            return (selected, written);
        }

        // An answer by header or key alone, as the question form and the companion tool send it.
        let Some(raw) = answers
            .and_then(|map| map.get(&self.header).or_else(|| map.get(&self.key)))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
        else {
            return (Vec::new(), None);
        };

        match &self.kind {
            FieldKind::SingleChoice(choices) => {
                if let Some(choice) = choices
                    .iter()
                    .find(|choice| choice.value == raw || choice.label == raw)
                {
                    (vec![choice.value.clone()], None)
                } else {
                    (Vec::new(), Some(raw.to_owned()))
                }
            }
            FieldKind::MultiChoice(choices) => parse_multi_answer_string(choices, raw),
            FieldKind::Text { .. } => (Vec::new(), Some(raw.to_owned())),
            FieldKind::Boolean => {
                let lower = raw.to_ascii_lowercase();
                if matches!(lower.as_str(), "true" | "yes") {
                    (vec!["true".into()], None)
                } else if matches!(lower.as_str(), "false" | "no") {
                    (vec!["false".into()], None)
                } else {
                    (Vec::new(), None)
                }
            }
        }
    }

    fn write_content(
        &self,
        content: &mut Map<String, Value>,
        selected: &[String],
        written: Option<&str>,
    ) -> DaemonResult<Option<String>> {
        match &self.kind {
            FieldKind::SingleChoice(choices) => {
                if let Some(chosen) = selected.first().and_then(|value| {
                    choices
                        .iter()
                        .find(|choice| choice.value == *value || choice.label == *value)
                }) {
                    content.insert(self.key.clone(), json!(chosen.value));
                    Ok(Some(chosen.label.clone()))
                } else if let Some(text) = written
                    && let Some(other_key) = &self.other_key
                {
                    content.insert(other_key.clone(), json!(text));
                    Ok(Some(text.to_owned()))
                } else if self.required {
                    Err(DaemonError::said(stoa_protocol::agent_text!(
                        "daemonAgents.questions.answerRequired"
                    )))
                } else {
                    Ok(None)
                }
            }
            FieldKind::MultiChoice(choices) => {
                let mut values = Vec::new();
                let mut labels = Vec::new();
                for item in selected {
                    if let Some(choice) = choices
                        .iter()
                        .find(|choice| choice.value == *item || choice.label == *item)
                        && !values.contains(&choice.value)
                    {
                        values.push(choice.value.clone());
                        labels.push(choice.label.clone());
                    }
                }
                if !values.is_empty() {
                    content.insert(self.key.clone(), json!(values));
                }
                if let Some(text) = written
                    && let Some(other_key) = &self.other_key
                {
                    content.insert(other_key.clone(), json!(text));
                    labels.push(text.to_owned());
                }
                if labels.is_empty() && self.required {
                    return Err(DaemonError::said(stoa_protocol::agent_text!(
                        "daemonAgents.questions.answerRequired"
                    )));
                }
                Ok((!labels.is_empty()).then(|| labels.join(", ")))
            }
            FieldKind::Text { .. } => {
                if let Some(text) = written {
                    content.insert(self.key.clone(), json!(text));
                    Ok(Some(text.to_owned()))
                } else if self.required {
                    Err(DaemonError::said(stoa_protocol::agent_text!(
                        "daemonAgents.questions.answerRequired"
                    )))
                } else {
                    Ok(None)
                }
            }
            FieldKind::Boolean => {
                let Some(value) = selected.first() else {
                    if self.required {
                        return Err(DaemonError::said(stoa_protocol::agent_text!(
                            "daemonAgents.questions.answerRequired"
                        )));
                    }
                    return Ok(None);
                };
                let parsed = match value.to_ascii_lowercase().as_str() {
                    "true" | "yes" => true,
                    "false" | "no" => false,
                    _ => {
                        return Err(DaemonError::said(stoa_protocol::agent_text!(
                            "daemonAgents.questions.invalidAnswer"
                        )));
                    }
                };
                content.insert(self.key.clone(), json!(parsed));
                Ok(Some(if parsed { "Yes" } else { "No" }.into()))
            }
        }
    }
}

impl Choice {
    fn project(&self) -> Value {
        let mut out = json!({"label": self.label, "value": self.value});
        if let Some(description) = &self.description {
            out["description"] = json!(description);
        }
        out
    }
}

/// Splits a legacy `", "`-joined multi-select answer even when option labels themselves contain `", "`.
fn parse_multi_answer_string(choices: &[Choice], raw: &str) -> (Vec<String>, Option<String>) {
    let mut ordered: Vec<&Choice> = choices.iter().collect();
    ordered.sort_by_key(|choice| std::cmp::Reverse(choice.label.len()));
    let mut selected = Vec::new();
    let mut rest_parts = Vec::new();
    let mut cursor = raw.trim();
    while !cursor.is_empty() {
        let matched = ordered.iter().find_map(|choice| {
            let after = cursor.strip_prefix(&choice.label)?;
            if after.is_empty() {
                Some((choice, ""))
            } else if let Some(next) = after.strip_prefix(", ") {
                Some((choice, next.trim_start()))
            } else {
                None
            }
        });
        if let Some((choice, next)) = matched {
            selected.push(choice.value.clone());
            cursor = next;
        } else if let Some((head, tail)) = cursor.split_once(", ") {
            let piece = head.trim();
            if !piece.is_empty() {
                rest_parts.push(piece);
            }
            cursor = tail.trim_start();
        } else {
            rest_parts.push(cursor);
            break;
        }
    }
    let written = (!rest_parts.is_empty()).then(|| rest_parts.join(", "));
    (selected, written)
}

fn parse_field_kind(key: &str, prop: &Value) -> Result<FieldKind, String> {
    let Some(obj) = prop.as_object() else {
        return Err(format!("schema property '{key}' is not an object"));
    };
    match obj.get("type").and_then(Value::as_str) {
        Some("string") => {
            if let Some(choices) = parse_choice_list(obj) {
                if choices.is_empty() {
                    return Err(format!("schema property '{key}' has empty choices"));
                }
                Ok(FieldKind::SingleChoice(choices))
            } else {
                let placeholder = non_empty(prop, "description").map(str::to_owned);
                Ok(FieldKind::Text { placeholder })
            }
        }
        Some("array") => {
            let Some(items) = obj.get("items").and_then(Value::as_object) else {
                return Err(format!("array property '{key}' has no items schema"));
            };
            let Some(choices) = parse_choice_list(items) else {
                return Err(format!(
                    "array property '{key}' has unsupported items schema"
                ));
            };
            if choices.is_empty() {
                return Err(format!("array property '{key}' has empty choices"));
            }
            Ok(FieldKind::MultiChoice(choices))
        }
        Some("boolean") => Ok(FieldKind::Boolean),
        Some(other) => Err(format!(
            "unsupported schema property '{key}' (type: {other})"
        )),
        None => Err(format!("schema property '{key}' has no type")),
    }
}

fn parse_choice_list(obj: &Map<String, Value>) -> Option<Vec<Choice>> {
    if let Some(entries) = obj
        .get("oneOf")
        .or_else(|| obj.get("anyOf"))
        .and_then(Value::as_array)
    {
        let mut choices = Vec::with_capacity(entries.len());
        for entry in entries {
            let value = entry.get("const").and_then(Value::as_str)?;
            let label = non_empty(entry, "title").unwrap_or(value);
            let description = non_empty(entry, "description").map(str::to_owned);
            choices.push(Choice {
                value: value.to_owned(),
                label: label.to_owned(),
                description,
            });
        }
        return Some(choices);
    }
    if let Some(entries) = obj.get("enum").and_then(Value::as_array) {
        let names = obj.get("enumNames").and_then(Value::as_array);
        let mut choices = Vec::with_capacity(entries.len());
        for (index, entry) in entries.iter().enumerate() {
            let value = entry.as_str()?;
            let label = names
                .and_then(|list| list.get(index))
                .and_then(Value::as_str)
                .filter(|name| !name.is_empty())
                .unwrap_or(value);
            choices.push(Choice {
                value: value.to_owned(),
                label: label.to_owned(),
                description: None,
            });
        }
        return Some(choices);
    }
    None
}

fn is_choice_property(prop: &Value) -> bool {
    let Some(obj) = prop.as_object() else {
        return false;
    };
    match obj.get("type").and_then(Value::as_str) {
        Some("string") => obj.contains_key("oneOf") || obj.contains_key("enum"),
        Some("array") => obj
            .get("items")
            .and_then(Value::as_object)
            .is_some_and(|items| {
                items.contains_key("anyOf")
                    || items.contains_key("oneOf")
                    || items.contains_key("enum")
            }),
        _ => false,
    }
}

fn is_plain_string_property(prop: &Value) -> bool {
    prop.as_object().is_some_and(|obj| {
        obj.get("type").and_then(Value::as_str) == Some("string")
            && !obj.contains_key("oneOf")
            && !obj.contains_key("enum")
    })
}

fn question_index(key: &str) -> Option<usize> {
    let digits = key.strip_prefix('q')?;
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse::<usize>().ok().filter(|n| *n > 0)
}

fn non_empty<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

fn unsupported(params: &Value, description: Option<String>, reason: String) -> Elicitation {
    let (raw, truncated) = raw_copy(params);
    Elicitation::Unsupported {
        reason,
        description,
        raw,
        truncated,
    }
}

pub(super) fn raw_copy(value: &Value) -> (String, bool) {
    let raw = serde_json::to_string_pretty(value).unwrap_or_default();
    let end = raw.floor_char_boundary(raw.len().min(RAW_LIMIT));
    (raw[..end].to_owned(), end < raw.len())
}

pub(super) fn unsupported_request_payload(
    id: &str,
    provider: &str,
    method: &str,
    description: Option<&str>,
    raw: &str,
    truncated: bool,
) -> Value {
    let mut offered = json!({
        "id": id,
        "provider": provider,
        "name": method,
        "kind": "unsupported",
        "title": format!("Unsupported request: {method}"),
        "detail": {"type": "plain_text", "text": raw},
        "actions": [{"id": "decline", "label": "Decline", "behavior": "deny", "variant": "danger"}],
    });
    if let Some(description) = description.filter(|text| !text.trim().is_empty()) {
        offered["description"] = json!(description);
    }
    if truncated {
        offered["metadata"] = json!({"truncated": true});
    }
    offered
}

pub(super) fn is_ask_question_tool(tool: &Value) -> bool {
    let name = tool["name"].as_str().unwrap_or_default();
    if name == "ask_question" {
        return true;
    }
    let title = tool["title"].as_str().unwrap_or_default();
    title.eq_ignore_ascii_case("run ask_question")
        && ask_question_entries(tool).is_some_and(|entries| !entries.is_empty())
}

fn ask_question_entries(tool: &Value) -> Option<&[Value]> {
    tool["rawInput"]["questions"]
        .as_array()
        .or_else(|| tool["args"]["questions"].as_array())
        .map(Vec::as_slice)
}

pub(super) fn format_ask_question_detail(
    tool: &Value,
    answer_summary: Option<&str>,
) -> Option<Value> {
    let questions = ask_question_entries(tool)?;
    if questions.is_empty() {
        return None;
    }
    let first_question = questions
        .first()
        .and_then(|q| non_empty(q, "question"))
        .map(str::to_owned);
    let mut text = questions
        .iter()
        .map(|question| {
            let prompt = non_empty(question, "question").unwrap_or("Question");
            let options = question["options"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(|option| format!("- {option}"))
                .collect::<Vec<_>>();
            if options.is_empty() {
                prompt.to_owned()
            } else {
                format!("{prompt}\n{}", options.join("\n"))
            }
        })
        .collect::<Vec<_>>()
        .join("\n\n");
    if let Some(answers) = answer_summary.filter(|s| !s.trim().is_empty()) {
        text.push_str("\n\nAnswers:\n");
        text.push_str(answers.trim());
    }
    let mut detail = json!({"type": "plain_text", "text": text, "icon": "brain"});
    if let Some(label) = first_question {
        detail["label"] = json!(label);
    }
    Some(detail)
}

/// Detects `agy acp`'s chat-fallback text (`<question>\n- [1] <option>...`) for a given `ask_question`.
pub(super) fn looks_like_chat_fallback(tool: &Value, assistant_text: &str) -> bool {
    let Some(questions) = ask_question_entries(tool) else {
        return false;
    };
    let Some(first) = questions.first() else {
        return false;
    };
    let Some(prompt) = non_empty(first, "question") else {
        return false;
    };
    if !assistant_text.contains(prompt) {
        return false;
    }
    let first_option = first["options"]
        .as_array()
        .and_then(|options| options.first())
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty());
    match first_option {
        Some(option) => assistant_text.contains(&format!("- [1] {option}")),
        None => assistant_text.contains("- [1] "),
    }
}

pub(super) fn question_fallback_notice(reason: Option<&str>) -> Value {
    if let Some(reason) = reason.map(str::trim).filter(|s| !s.is_empty()) {
        json!({
            "type": "notification",
            "level": "warning",
            "message": format!("Fallback: Question was shown as plain text instead of a question form ({reason})."),
            "messageText": {
                "kind": "acp.questionFallbackWithReason",
                "params": {"reason": reason},
            },
        })
    } else {
        json!({
            "type": "notification",
            "level": "warning",
            "message": "Fallback: Question was shown as plain text instead of a question form (agent fell back to chat text without elicitation).",
            "messageText": {"kind": "acp.questionFallback"},
        })
    }
}

pub(super) fn unsupported_request_notice(method: &str, reason: Option<&str>) -> Value {
    if let Some(reason) = reason.map(str::trim).filter(|s| !s.is_empty()) {
        json!({
            "type": "notification",
            "level": "warning",
            "message": format!("Fallback: Declined unsupported ACP request {method} ({reason})."),
            "messageText": {
                "kind": "acp.unsupportedRequestWithReason",
                "params": {"method": method, "reason": reason},
            },
        })
    } else {
        json!({
            "type": "notification",
            "level": "warning",
            "message": format!("Fallback: Declined unsupported ACP request {method}."),
            "messageText": {
                "kind": "acp.unsupportedRequest",
                "params": {"method": method},
            },
        })
    }
}

/// Inserts fallback warning rows before `ask_question` chat-fallback messages in replayed history.
pub(super) fn annotate_replayed_fallbacks(rows: &mut Vec<super::live_state::HistoryRow>) {
    let mut pending_tool: Option<(Option<String>, Value)> = None;
    let mut insert_at: BTreeMap<usize, Value> = BTreeMap::new();
    for (index, row) in rows.iter().enumerate() {
        match row.item["type"].as_str() {
            Some("user_message") => {
                pending_tool = None;
            }
            Some("tool_call") if row.item["name"] == "ask_question" => {
                if let Some(raw) = row.item["metadata"].get("acpAskQuestion") {
                    pending_tool = Some((row.turn.clone(), raw.clone()));
                }
            }
            Some("assistant_message") => {
                if let Some((turn, tool)) = pending_tool.as_ref()
                    && *turn == row.turn
                    && let Some(text) = row.item["text"].as_str()
                    && looks_like_chat_fallback(tool, text)
                {
                    insert_at.insert(index, question_fallback_notice(None));
                    pending_tool = None;
                }
            }
            _ => {}
        }
    }
    for (offset, (index, notice)) in insert_at.into_iter().enumerate() {
        let turn = rows[index + offset].turn.clone();
        rows.insert(
            index + offset,
            super::live_state::HistoryRow {
                item: notice,
                turn,
                message: None,
                time: None,
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn agy_params() -> Value {
        json!({
            "sessionId": "s1",
            "toolCallId": "call_1",
            "mode": "form",
            "message": "The agent has 2 questions.",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "q1": {
                        "type": "string",
                        "title": "Pick one?",
                        "oneOf": [
                            {"const": "1", "title": "(Recommended) Alpha, with comma"},
                            {"const": "2", "title": "Beta"}
                        ]
                    },
                    "q1_other": {
                        "type": "string",
                        "title": "Other",
                        "description": "Optional free-form answer to: Pick one?"
                    },
                    "q2": {
                        "type": "array",
                        "title": "Pick many?",
                        "items": {
                            "anyOf": [
                                {"const": "1", "title": "First, item"},
                                {"const": "2", "title": "Second"}
                            ]
                        }
                    },
                    "q2_other": {
                        "type": "string",
                        "title": "Other",
                        "description": "Optional free-form answer to: Pick many?"
                    }
                }
            }
        })
    }

    #[test]
    fn parses_antigravity_elicitation_and_encodes_structured_and_legacy_answers() {
        let Elicitation::Form(form) = ElicitationForm::parse(&agy_params()) else {
            panic!("expected form elicitation");
        };
        let req = form.permission_request("req-1", "antigravity", true);
        assert_eq!(req["kind"], "question");
        assert_eq!(req["name"], "ask_question");
        assert_eq!(req["input"]["structured"], true);
        let questions = req["input"]["questions"].as_array().unwrap();
        assert_eq!(questions.len(), 2);
        assert_eq!(questions[0]["id"], "q1");
        assert_eq!(questions[0]["header"], "1");
        assert_eq!(questions[0]["multiSelect"], false);
        assert_eq!(questions[0]["allowOther"], true);
        assert_eq!(questions[0]["options"][0]["value"], "1");
        assert!(questions[0].get("placeholder").is_none());
        assert_eq!(questions[1]["id"], "q2");
        assert_eq!(questions[1]["multiSelect"], true);

        let (encoded, summary) = form
            .encode_answer(&json!({
                "behavior": "allow",
                "updatedInput": {
                    "responses": {
                        "q1": {"selected": ["1"]},
                        "q2": {"selected": ["1", "2"], "written": "custom note"}
                    }
                }
            }))
            .unwrap();
        assert_eq!(
            encoded,
            json!({
                "action": "accept",
                "content": {"q1": "1", "q2": ["1", "2"], "q2_other": "custom note"}
            })
        );
        assert!(summary.unwrap().contains("custom note"));

        // Legacy client compatibility (no `responses`, only comma-joined `answers`)
        let (legacy, _) = form
            .encode_answer(&json!({
                "behavior": "allow",
                "updatedInput": {
                    "answers": {
                        "1": "(Recommended) Alpha, with comma",
                        "2": "First, item, Second, extra note"
                    }
                }
            }))
            .unwrap();
        assert_eq!(
            legacy,
            json!({
                "action": "accept",
                "content": {"q1": "1", "q2": ["1", "2"], "q2_other": "extra note"}
            })
        );
    }

    #[test]
    fn sorts_ten_or_more_numbered_questions_numerically() {
        let mut props = Map::new();
        for i in 1..=11 {
            props.insert(
                format!("q{i}"),
                json!({"type": "string", "title": format!("Q{i}"), "oneOf": [{"const": "1", "title": "Yes"}]}),
            );
        }
        let params = json!({
            "mode": "form",
            "requestedSchema": {"type": "object", "properties": props}
        });
        let Elicitation::Form(form) = ElicitationForm::parse(&params) else {
            panic!("expected form");
        };
        let ids: Vec<&str> = form.fields.iter().map(|f| f.key.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "q1", "q2", "q3", "q4", "q5", "q6", "q7", "q8", "q9", "q10", "q11"
            ]
        );
    }

    #[test]
    fn marks_url_mode_and_unsupported_schema_types_as_unsupported() {
        let url_req = json!({"mode": "url", "message": "Sign in", "url": "https://example.com"});
        assert!(matches!(
            ElicitationForm::parse(&url_req),
            Elicitation::Unsupported { reason, .. } if reason.contains("url")
        ));

        let num_req = json!({
            "mode": "form",
            "requestedSchema": {
                "type": "object",
                "properties": {"count": {"type": "integer", "title": "Count"}}
            }
        });
        assert!(matches!(
            ElicitationForm::parse(&num_req),
            Elicitation::Unsupported { reason, .. } if reason.contains("integer")
        ));
    }

    #[test]
    fn detects_antigravity_chat_fallback_text() {
        let tool = json!({
            "name": "ask_question",
            "rawInput": {
                "questions": [{
                    "question": "Color?",
                    "options": ["Red", "Blue"],
                    "is_multi_select": false
                }]
            }
        });
        assert!(looks_like_chat_fallback(
            &tool,
            "\nColor?\n- [1] Red\n- [2] Blue\n"
        ));
        assert!(!looks_like_chat_fallback(&tool, "DONE"));
    }
}
