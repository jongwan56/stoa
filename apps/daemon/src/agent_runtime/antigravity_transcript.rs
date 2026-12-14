//! Read what Antigravity's session transcript records beyond its `session/load` replay: when each
//! step happened, the answers its questions got and where it compacted the conversation.
use super::{acp_elicitation, antigravity_images, live_state::HistoryRow};
use crate::agent::{ShellEnvironment, native_records};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Step {
    pub index: u64,
    pub time: Option<String>,
    pub kind: StepKind,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) enum StepKind {
    /// A prompt, and whether it was `/compact`.
    User { compact: bool },
    /// The model's words.
    Message,
    /// A tool call; an `ask_question` keeps what it returned, the user's answers.
    Tool {
        name: String,
        result: Option<String>,
    },
    /// agy summarized the conversation, reading `tokens` of it.
    Checkpoint { tokens: Option<u64> },
}

#[derive(Deserialize)]
struct Record {
    step_index: u64,
    #[serde(rename = "type")]
    kind: String,
    created_at: Option<String>,
    content: Option<String>,
    #[serde(default)]
    tool_calls: Vec<Call>,
    input_tokens: Option<u64>,
    cache_read_tokens: Option<u64>,
}

#[derive(Deserialize)]
struct Call {
    name: String,
}

pub(super) async fn read(env: &ShellEnvironment, arguments: &[String], session: &str) -> Vec<Step> {
    let Some(brain) = antigravity_images::session_brain_dir(env, arguments, session) else {
        return Vec::new();
    };
    let transcript = antigravity_images::transcript_path(&brain);
    native_records::read(move |stop| {
        let mut steps = Steps::default();
        native_records::scan::<()>(&transcript, stop, |line| {
            if let Ok(record) = serde_json::from_str::<Record>(line) {
                steps.push(record);
            }
            None
        });
        Some(steps.steps)
    })
    .await
    .unwrap_or_default()
}

#[derive(Default)]
struct Steps {
    steps: Vec<Step>,
    /// Tool calls whose results come next, in the order the model made them.
    awaiting: VecDeque<usize>,
}

impl Steps {
    fn push(&mut self, record: Record) {
        let time = record.created_at.as_deref().and_then(stamp);
        let mut add = |kind| {
            self.steps.push(Step {
                index: record.step_index,
                time: time.clone(),
                kind,
            });
        };
        match record.kind.as_str() {
            "USER_INPUT" => {
                let request = antigravity_images::extract_user_request(
                    record.content.as_deref().unwrap_or_default(),
                );
                let request = request.trim();
                add(StepKind::User {
                    compact: request == "/compact" || request.starts_with("/compact "),
                });
                self.awaiting.clear();
            }
            "PLANNER_RESPONSE" => {
                if record
                    .content
                    .as_deref()
                    .is_some_and(|text| !text.trim().is_empty())
                {
                    add(StepKind::Message);
                }
                self.awaiting.clear();
                for call in record.tool_calls {
                    self.awaiting.push_back(self.steps.len());
                    self.steps.push(Step {
                        index: record.step_index,
                        time: time.clone(),
                        kind: StepKind::Tool {
                            name: call.name,
                            result: None,
                        },
                    });
                }
            }
            "GENERIC" => {
                if let Some(step) = self
                    .awaiting
                    .pop_front()
                    .and_then(|index| self.steps.get_mut(index))
                {
                    // The call ran when its result step began.
                    step.time = time.or(step.time.take());
                    if let StepKind::Tool { name, result } = &mut step.kind
                        && name == "ask_question"
                    {
                        *result = record.content;
                    }
                }
            }
            "CHECKPOINT" => add(StepKind::Checkpoint {
                tokens: record
                    .input_tokens
                    .zip(record.cache_read_tokens)
                    .map(|(input, cached)| input + cached)
                    .or(record.input_tokens),
            }),
            _ => {}
        }
    }
}

pub(super) fn stamp(created_at: &str) -> Option<String> {
    let time = created_at.parse::<jiff::Timestamp>().ok()?;
    Some(format!("{time:.3}"))
}

/// Gives replayed rows what the transcript knows of them: each row its step's time, an answered
/// question its answers, and a compaction its line where agy compacted. A user row is known by the
/// step its images were matched to; other rows follow it in order.
pub(super) fn enrich(
    rows: Vec<HistoryRow>,
    steps: &[Step],
    tools: &HashMap<String, Value>,
) -> Vec<HistoryRow> {
    let mut out = Vec::with_capacity(rows.len());
    let mut cursor = 0;
    for mut row in rows {
        let ty = row.item["type"].as_str().unwrap_or_default();
        let tool = row.item["callId"].as_str().and_then(|id| tools.get(id));
        let found = match ty {
            "user_message" => row
                .message
                .as_deref()
                .and_then(antigravity_images::parse_prompt_id)
                .and_then(|index| {
                    steps[cursor..].iter().position(|step| {
                        step.index == index && matches!(step.kind, StepKind::User { .. })
                    })
                }),
            "assistant_message" => next(&steps[cursor..], |kind| *kind == StepKind::Message),
            "todo" | "tool_call" => {
                let name = if ty == "todo" {
                    Some("update_steps")
                } else {
                    tool.and_then(|tool| tool["name"].as_str())
                };
                name.and_then(|wanted| {
                    next(
                        &steps[cursor..],
                        |kind| matches!(kind, StepKind::Tool { name, .. } if name == wanted),
                    )
                })
            }
            _ => None,
        };
        if let Some(offset) = found {
            compactions(&mut out, &steps[..cursor + offset], cursor);
            let step = &steps[cursor + offset];
            row.time = step.time.clone();
            if let (
                StepKind::Tool {
                    result: Some(result),
                    ..
                },
                Some(tool),
            ) = (&step.kind, tool)
                && let Some(answers) = answers(result, &tool["rawInput"]["questions"])
                && let Some(detail) =
                    acp_elicitation::format_ask_question_detail(tool, Some(&answers))
            {
                row.item["detail"] = detail;
            }
            cursor += offset + 1;
        }
        out.push(row);
    }
    compactions(&mut out, steps, cursor);
    out
}

/// The next step of a kind, not past the next prompt.
fn next(steps: &[Step], wanted: impl Fn(&StepKind) -> bool) -> Option<usize> {
    steps
        .iter()
        .take_while(|step| !matches!(step.kind, StepKind::User { .. }))
        .position(|step| wanted(&step.kind))
}

/// The compaction lines for the checkpoints in `steps[from..]`, in the turn of the row before.
fn compactions(out: &mut Vec<HistoryRow>, steps: &[Step], from: usize) {
    for (index, step) in steps.iter().enumerate().skip(from) {
        if let StepKind::Checkpoint { tokens } = step.kind {
            out.push(HistoryRow {
                item: compaction(
                    steps[..index]
                        .iter()
                        .rev()
                        .find_map(|step| match step.kind {
                            StepKind::User { compact } => Some(compact),
                            _ => None,
                        })
                        == Some(true),
                    tokens,
                ),
                turn: out.last().and_then(|row| row.turn.clone()),
                message: None,
                time: step.time.clone(),
            });
        }
    }
}

/// The compaction line for a checkpoint: manual when it answered `/compact`.
pub(super) fn compaction(manual: bool, tokens: Option<u64>) -> Value {
    let mut item = json!({"type":"compaction","status":"completed",
        "trigger":if manual { "manual" } else { "auto" }});
    if let Some(tokens) = tokens {
        item["preTokens"] = json!(tokens);
    }
    item
}

/// The checkpoints that came after the prompt at step `after`, before any later prompt.
pub(super) fn checkpoints_after(steps: &[Step], after: u64) -> Vec<Value> {
    let manual = steps
        .iter()
        .rev()
        .find(|step| step.index <= after && matches!(step.kind, StepKind::User { .. }))
        .is_some_and(|prompt| prompt.kind == StepKind::User { compact: true });
    steps
        .iter()
        .skip_while(|step| step.index <= after)
        .take_while(|step| !matches!(step.kind, StepKind::User { .. }))
        .filter_map(|step| match step.kind {
            StepKind::Checkpoint { tokens } => Some(compaction(manual, tokens)),
            _ => None,
        })
        .collect()
}

/// The user's answers as `ask_question` returned them (`A1: …` per question, after agy's times),
/// each under its question.
fn answers(result: &str, questions: &Value) -> Option<String> {
    let mut body = result;
    while body.starts_with("Created At: ") || body.starts_with("Completed At: ") {
        body = body.split_once('\n').map_or("", |(_, after)| after);
    }
    let body = body.trim();
    if body.is_empty() {
        return None;
    }
    let mut answers: Vec<String> = Vec::new();
    for line in body.split('\n') {
        let numbered = line
            .strip_prefix('A')
            .and_then(|rest| rest.split_once(':'))
            .filter(|(number, _)| number.parse::<usize>().ok() == Some(answers.len() + 1));
        match (numbered, answers.last_mut()) {
            (Some((_, answer)), _) => answers.push(answer.trim_start().to_owned()),
            (None, Some(last)) => {
                last.push('\n');
                last.push_str(line);
            }
            (None, None) => return Some(body.to_owned()),
        }
    }
    Some(
        answers
            .iter()
            .enumerate()
            .map(|(index, answer)| {
                let answer = answer.trim_end();
                match questions[index]["question"].as_str() {
                    Some(question) => format!("{question}: {answer}"),
                    None => format!("A{}: {answer}", index + 1),
                }
            })
            .collect::<Vec<_>>()
            .join("\n"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn steps(lines: &[Value]) -> Vec<Step> {
        let mut steps = Steps::default();
        for line in lines {
            steps.push(serde_json::from_value(line.clone()).unwrap());
        }
        steps.steps
    }

    fn row(item: Value, turn: &str, message: Option<&str>) -> HistoryRow {
        HistoryRow {
            item,
            turn: Some(turn.into()),
            message: message.map(str::to_owned),
            time: None,
        }
    }

    fn transcript() -> Vec<Step> {
        steps(&[
            json!({"step_index":0,"type":"USER_INPUT","created_at":"2026-12-01T14:31:12Z",
                "content":"<USER_REQUEST>\nask me\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n…"}),
            json!({"step_index":1,"type":"PLANNER_RESPONSE","created_at":"2026-12-01T14:31:13Z",
                "tool_calls":[{"name":"update_steps","args":{}},{"name":"ask_question","args":{}}]}),
            json!({"step_index":2,"type":"GENERIC","created_at":"2026-12-01T14:31:15Z","content":"OK"}),
            json!({"step_index":3,"type":"GENERIC","created_at":"2026-12-01T14:31:59Z",
                "content":"Created At: x\nCompleted At: y\nA1: hello, first option\nA2: One\n\nmore"}),
            json!({"step_index":4,"type":"PLANNER_RESPONSE","created_at":"2026-12-01T14:32:03Z","content":"Wrote it."}),
            json!({"step_index":5,"type":"USER_INPUT","created_at":"2026-12-01T14:33:20Z",
                "content":"<USER_REQUEST>\n/compact\n</USER_REQUEST>"}),
            json!({"step_index":6,"type":"CHECKPOINT","created_at":"2026-12-01T14:33:21Z",
                "input_tokens":2974,"cache_read_tokens":15877,"content":"# Resuming"}),
        ])
    }

    #[test]
    fn replayed_rows_take_step_times_answers_and_compaction_lines() {
        let questions = json!([{"question":"Greeting?","options":["hello","hi"]},
            {"question":"Many?","options":["One","Two"]}]);
        let tools = HashMap::from([(
            "ask".to_owned(),
            json!({"name":"ask_question","rawInput":{"questions":questions}}),
        )]);
        let rows = vec![
            row(
                json!({"type":"user_message","text":"ask me"}),
                "t1",
                Some("step:0"),
            ),
            row(json!({"type":"todo","items":[]}), "t1", None),
            row(
                json!({"type":"tool_call","callId":"ask","detail":{}}),
                "t1",
                None,
            ),
            row(
                json!({"type":"assistant_message","text":"Wrote it."}),
                "t1",
                None,
            ),
            row(
                json!({"type":"user_message","text":"/compact"}),
                "t2",
                Some("step:5"),
            ),
        ];
        let rows = enrich(rows, &transcript(), &tools);
        let times = rows
            .iter()
            .map(|row| row.time.as_deref())
            .collect::<Vec<_>>();
        assert_eq!(
            times,
            vec![
                Some("2026-12-01T14:31:12.000Z"),
                Some("2026-12-01T14:31:15.000Z"),
                Some("2026-12-01T14:31:59.000Z"),
                Some("2026-12-01T14:32:03.000Z"),
                Some("2026-12-01T14:33:20.000Z"),
                Some("2026-12-01T14:33:21.000Z"),
            ]
        );
        assert!(
            rows[2].item["detail"]["text"]
                .as_str()
                .unwrap()
                .ends_with("Answers:\nGreeting?: hello, first option\nMany?: One\n\nmore")
        );
        assert_eq!(
            rows[5].item,
            json!({"type":"compaction","status":"completed","trigger":"manual","preTokens":18851})
        );
        assert_eq!(rows[5].turn.as_deref(), Some("t2"));
    }

    #[test]
    fn rows_the_transcript_does_not_know_keep_no_time() {
        let rows = enrich(
            vec![row(
                json!({"type":"user_message","text":"other"}),
                "t1",
                None,
            )],
            &transcript(),
            &HashMap::new(),
        );
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].time, None);
        // The checkpoint still has its line, after what was replayed.
        assert_eq!(rows[1].item["type"], "compaction");
    }

    #[test]
    fn a_turn_finds_the_checkpoints_after_its_prompt() {
        let transcript = transcript();
        assert_eq!(
            checkpoints_after(&transcript, 5),
            vec![
                json!({"type":"compaction","status":"completed","trigger":"manual","preTokens":18851})
            ]
        );
        assert!(checkpoints_after(&transcript, 6).is_empty());
        // An earlier turn's search stops at the next prompt.
        assert!(checkpoints_after(&transcript, 0).is_empty());
    }

    #[test]
    fn answers_without_numbers_stay_as_agy_wrote_them() {
        assert_eq!(
            answers("Created At: x\nUser Skipped", &json!([])),
            Some("User Skipped".into())
        );
        assert_eq!(answers("Created At: x\n", &json!([])), None);
        assert_eq!(
            answers("A1: \nA2: x", &json!([{"question":"Q1"}])),
            Some("Q1: \nA2: x".into())
        );
    }
}
