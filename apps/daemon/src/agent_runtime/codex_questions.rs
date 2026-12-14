//! Codex emits async questions as messages. Replies are regular user input to the same turn.
use crate::error::{DaemonError, DaemonResult};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub(crate) const NAME: &str = "request_user_input_async";
const REPLY_START: &str = "<send_user_message_question_reply>";
const REPLY_END: &str = "</send_user_message_question_reply>";

pub(super) struct QuestionSet {
    pub(super) turn: String,
    pub(super) request: Value,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Answer {
    pub(super) question_item_id: String,
    question: String,
    answer: String,
}

pub(super) fn is_question(item: &Value) -> bool {
    item["type"] == "agentMessage"
        && item["delivery"] == "async"
        && item["questions"].as_array().is_some_and(|questions| {
            questions
                .iter()
                .any(|question| question["title"].is_string())
        })
}

impl QuestionSet {
    pub(super) fn read(turn: &str, item: &Value) -> Option<Self> {
        if !is_question(item) {
            return None;
        }
        let id = item["id"].as_str()?;
        let questions: Vec<_> = item["questions"]
            .as_array()?
            .iter()
            .enumerate()
            .filter_map(|(index, question)| {
                let title = question["title"].as_str()?;
                let options: Vec<_> = question["options"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(|label| json!({"label":label}))
                    .collect();
                Some(json!({
                    "id":json!([NAME,id,index]).to_string(),"header":(index + 1).to_string(),
                    "question":title,"options":options,"allowOther":true,
                }))
            })
            .collect();
        Some(Self {
            turn: turn.into(),
            request: json!({
                "id":id,"name":NAME,"kind":"question","provider":"codex",
                "title":questions[0]["question"],"description":questions[0]["question"],
                "input":{"questions":questions},"metadata":{"turnId":turn},
            }),
        })
    }

    pub(super) fn reply(&self, verdict: &Value) -> DaemonResult<Option<(String, String)>> {
        if verdict["behavior"] == "deny" {
            return Ok(None);
        }
        let questions = self.request["input"]["questions"].as_array().unwrap();
        let answers = verdict["updatedInput"]["answers"]
            .as_object()
            .filter(|_| verdict["behavior"] == "allow")
            .ok_or_else(|| {
                DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.questions.unreadable"
                ))
            })?;
        let mut replies = Vec::with_capacity(answers.len());
        for question in questions {
            let Some(answer) = question["header"]
                .as_str()
                .and_then(|header| answers.get(header))
            else {
                continue;
            };
            let answer = answer
                .as_str()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| {
                    DaemonError::said(stoa_protocol::agent_text!("daemonAgents.questions.empty"))
                })?;
            replies.push(Answer {
                question_item_id: question["id"].as_str().unwrap().into(),
                question: question["question"].as_str().unwrap().into(),
                answer: answer.into(),
            });
        }
        if replies.is_empty() || replies.len() != answers.len() {
            return Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.questions.mismatch"
            )));
        }
        let wire = format!("{REPLY_START}\n{}\n{REPLY_END}", json!(replies));
        Ok(Some((wire, display(&replies))))
    }
}

pub(super) fn decode(text: &str) -> Option<Vec<Answer>> {
    let body = text
        .trim()
        .strip_prefix(REPLY_START)?
        .strip_suffix(REPLY_END)?
        .trim();
    serde_json::from_str(body)
        .or_else(|_| serde_json::from_str::<Answer>(body).map(|answer| vec![answer]))
        .ok()
        .filter(|answers: &Vec<Answer>| !answers.is_empty())
}

pub(super) fn display(answers: &[Answer]) -> String {
    answers
        .iter()
        .map(|answer| format!("{}\n{}", answer.question, answer.answer))
        .collect::<Vec<_>>()
        .join("\n\n")
}

pub(super) fn answered_item(answer: &Answer) -> Option<String> {
    let (name, item, _): (String, String, usize) =
        serde_json::from_str(&answer.question_item_id).ok()?;
    (name == NAME).then_some(item)
}
