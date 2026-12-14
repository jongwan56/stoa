//! Read a Codex thread in protocol order, including the end of interrupted turns.
use super::{
    codex_children,
    codex_events::{project_item, recorded_outcome, turn_error},
    codex_live::reply_result,
    live_state::HistoryRow,
    timeline::RecordedOutcome,
};
use crate::{
    error::{DaemonError, DaemonResult},
    provider_rpc::Caller,
};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    time::Duration,
};

const PAGE_SIZE: u64 = 100;

#[derive(Default)]
pub(super) struct History {
    pub rows: Vec<HistoryRow>,
    pub children: Vec<(String, Value)>,
}

impl History {
    fn push(&mut self, thread: &str, native: &Value, turn: &Value, start: &Value, end: &Value) {
        self.children
            .extend(codex_children::item_updates(native, thread, thread));
        self.rows.extend(row(native, turn, start, end));
    }
}

pub(super) async fn read_child(caller: &Caller, id: &str) -> DaemonResult<(Value, History)> {
    let info = request(
        caller,
        "thread/read",
        json!({"threadId":id,"includeTurns":false}),
    )
    .await?;
    let mut thread = info["thread"].clone();
    if thread["id"] != id {
        return Err(DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.codex.childIdMismatch"
        )));
    }
    let history = read(caller, &thread).await?;
    let mut metadata = json!({});
    for (native, display) in [
        ("agentNickname", "title"),
        ("agentRole", "description"),
        ("cwd", "cwd"),
    ] {
        if let Some(value) = thread.get_mut(native).filter(|value| value.is_string()) {
            metadata[display] = value.take();
        }
    }
    Ok((metadata, history))
}

pub(super) async fn read(caller: &Caller, thread: &Value) -> DaemonResult<History> {
    read_excluding(caller, thread, &HashSet::new()).await
}

pub(super) async fn read_excluding(
    caller: &Caller,
    thread: &Value,
    exclude_turns: &HashSet<String>,
) -> DaemonResult<History> {
    let id = thread["id"].as_str().ok_or_else(|| {
        DaemonError::said(stoa_protocol::agent_text!("daemonAgents.codex.noSessionId"))
    })?;
    let mut history = if thread["historyMode"] == "paginated" {
        read_pages(caller, id).await?
    } else {
        let result = request(
            caller,
            "thread/read",
            json!({"threadId":id,"includeTurns":true}),
        )
        .await;
        match result {
            Ok(result) => legacy_rows(&result["thread"]),
            Err(error) if is_oversized(&error) => History {
                children: Vec::new(),
                rows: vec![notice(
                    format!(
                        "This Codex thread's history is too large to load in one read. To move it to paginated history, run `codex migrate-rollouts --apply --thread {id}` with Codex 0.148 or newer."
                    ),
                    json!({"kind":"codex.historyTooLarge","params":{"threadId":id}}),
                    None,
                )],
            },
            Err(error) => return Err(error),
        }
    };
    if !exclude_turns.is_empty() {
        history.rows.retain(|row| {
            row.turn
                .as_deref()
                .is_none_or(|turn| !exclude_turns.contains(turn))
        });
    }
    Ok(history)
}

fn legacy_rows(thread: &Value) -> History {
    let mut history = History::default();
    let id = thread["id"].as_str().unwrap_or_default();
    for turn in thread["turns"].as_array().into_iter().flatten() {
        for item in turn["items"].as_array().into_iter().flatten() {
            history.push(
                id,
                item,
                &turn["id"],
                &turn["startedAt"],
                &turn["completedAt"],
            );
        }
        history.rows.extend(ending(turn));
    }
    history
}

struct ClosedTurns {
    turns: Vec<Value>,
    indexes: HashMap<String, usize>,
    next: usize,
}

impl ClosedTurns {
    async fn load(caller: &Caller, thread: &str) -> DaemonResult<Self> {
        let mut cursors = HashSet::new();
        let mut cursor = Value::Null;
        let mut turns = Vec::new();
        let mut indexes = HashMap::new();
        loop {
            let raw = caller.request("thread/turns/list", json!({
                "threadId":thread,"limit":PAGE_SIZE,"sortDirection":"asc","itemsView":"notLoaded","cursor":cursor,
            }), Duration::from_secs(30)).await?;
            if raw["error"].is_object() {
                break;
            }
            let response = reply_result(raw)?;
            for turn in response["data"].as_array().into_iter().flatten() {
                if let Some(id) = turn["id"].as_str() {
                    indexes.insert(id.to_owned(), turns.len());
                    turns.push(turn.clone());
                }
            }
            let Some(next) = response["nextCursor"].as_str() else {
                break;
            };
            if !cursors.insert(next.to_owned()) {
                break;
            }
            cursor = json!(next);
        }
        Ok(Self {
            turns,
            indexes,
            next: 0,
        })
    }

    fn append_through(&mut self, end: usize, rows: &mut Vec<HistoryRow>) {
        rows.extend(self.turns[self.next..end].iter().flat_map(ending));
        self.next = end;
    }
}

async fn read_pages(caller: &Caller, thread: &str) -> DaemonResult<History> {
    let mut turns = ClosedTurns::load(caller, thread).await?;
    let mut history = History::default();
    let mut cursor = Value::Null;
    let mut cursors = HashSet::new();
    let mut limit = PAGE_SIZE;
    loop {
        let response = match request(
            caller,
            "thread/items/list",
            json!({
                "threadId":thread,"limit":limit,"sortDirection":"asc","cursor":cursor,
            }),
        )
        .await
        {
            Ok(response) => response,
            Err(error) if is_oversized(&error) && limit > 1 => {
                limit /= 2;
                continue;
            }
            Err(error) if is_oversized(&error) => {
                history.rows.push(notice(
                    "The rest of this Codex thread's history is too large to load.".into(),
                    json!({"kind":"codex.historyRestTooLarge"}),
                    None,
                ));
                return Ok(history);
            }
            Err(error) => return Err(error),
        };
        let page = response["data"].as_array().ok_or_else(|| {
            DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.codex.noHistoryPage"
            ))
        })?;
        for entry in page {
            let turn = &entry["turnId"];
            if let Some(end) = turn.as_str().and_then(|id| turns.indexes.get(id).copied())
                && end > turns.next
            {
                turns.append_through(end, &mut history.rows);
            }
            history.push(
                thread,
                &entry["item"],
                turn,
                &entry["startedAtMs"],
                &entry["completedAtMs"],
            );
        }
        let Some(next) = response["nextCursor"].as_str() else {
            break;
        };
        if !cursors.insert(next.to_owned()) {
            return Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.codex.historyPageRepeated"
            )));
        }
        cursor = json!(next);
    }
    turns.append_through(turns.turns.len(), &mut history.rows);
    Ok(history)
}

async fn request(caller: &Caller, method: &str, params: Value) -> DaemonResult<Value> {
    reply_result(
        caller
            .request(method, params, Duration::from_secs(30))
            .await?,
    )
}

fn row(native: &Value, turn: &Value, start: &Value, end: &Value) -> Option<HistoryRow> {
    let item = project_item(native, false)?;
    let (first, second) = if item["type"] == "user_message" {
        (start, end)
    } else {
        (end, start)
    };
    let time = time(&native["timestamp"])
        .or_else(|| time(&native["createdAt"]))
        .or_else(|| time(&native["created_at"]))
        .or_else(|| time(first))
        .or_else(|| time(second));
    Some(HistoryRow {
        item,
        turn: turn.as_str().map(str::to_owned),
        message: native["id"].as_str().map(str::to_owned),
        time,
    })
}

fn time(value: &Value) -> Option<String> {
    let timestamp: jiff::Timestamp = if let Some(text) = value.as_str() {
        text.trim().parse().ok()?
    } else {
        let value = value.as_i64()?;
        let millis = if value > 1_000_000_000_000 {
            value
        } else {
            value.checked_mul(1000)?
        };
        jiff::Timestamp::from_millisecond(millis).ok()?
    };
    Some(format!("{timestamp:.3}"))
}

pub(super) fn ending(turn: &Value) -> impl Iterator<Item = HistoryRow> {
    error_row(turn).into_iter().chain(outcome_row(turn))
}

fn error_row(turn: &Value) -> Option<HistoryRow> {
    (recorded_outcome(turn) == Some(RecordedOutcome::Failed))
        .then(|| terminal_row(turn, json!({"type":"error","message":turn_error(turn)})))
        .flatten()
}

pub(super) fn outcome_row(turn: &Value) -> Option<HistoryRow> {
    terminal_row(turn, recorded_outcome(turn)?.item())
}

fn terminal_row(turn: &Value, item: Value) -> Option<HistoryRow> {
    Some(HistoryRow {
        item,
        turn: Some(turn["id"].as_str()?.to_owned()),
        message: None,
        time: time(&turn["completedAt"]),
    })
}

fn notice(message: String, text: Value, time: Option<String>) -> HistoryRow {
    HistoryRow {
        item: json!({"type":"notification","level":"info","message":message,"messageText":text}),
        turn: None,
        message: None,
        time,
    }
}

fn is_oversized(error: &DaemonError) -> bool {
    matches!(error, DaemonError::ResponseTooLarge)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::provider_rpc::Connection;

    #[test]
    fn old_turns_keep_prompt_times_and_the_recorded_interruption() {
        let rows = legacy_rows(&json!({"turns":[{
            "id":"first","status":"interrupted","startedAt":1_700_000_000,"completedAt":1_700_000_001,
            "items":[{"id":"native","type":"userMessage","content":[{"type":"text","text":"hello"}]}],
        }]})).rows;
        assert_eq!(rows[0].time.as_deref(), Some("2023-11-14T22:13:20.000Z"));
        assert_eq!(rows[0].message.as_deref(), Some("native"));
        assert_eq!(
            rows[1].item,
            json!({"type":"turn_outcome","outcome":"interrupted"})
        );
        assert_eq!(rows[1].turn.as_deref(), Some("first"));
        assert_eq!(rows[1].time.as_deref(), Some("2023-11-14T22:13:21.000Z"));
    }

    #[test]
    fn a_failed_turn_keeps_its_error_as_live() {
        let rows = legacy_rows(&json!({"turns":[{
            "id":"failed","status":"failed","completedAt":1_700_000_001,
            "error":{"message":"Quota exceeded"},
            "items":[{"id":"native","type":"userMessage","content":[{"type":"text","text":"hello"}]}],
        }]})).rows;
        assert_eq!(
            rows[1].item,
            json!({"type":"error","message":"Quota exceeded"})
        );
        assert_eq!(rows[1].turn.as_deref(), Some("failed"));
        assert_eq!(
            rows[2].item,
            json!({"type":"turn_outcome","outcome":"failed"})
        );
        assert_eq!(rows[2].turn.as_deref(), Some("failed"));
    }

    #[tokio::test]
    async fn reads_pages_through_empty_interrupted_turns_and_retries_large_replies() {
        let mut mock = crate::process::async_command("/bin/sh");
        mock.args(["-c", r#"
            IFS= read -r request
            case "$request" in *'"method":"thread/turns/list"'*) ;; *) exit 2;; esac
            printf '%s\n' '{"id":1,"result":{"data":[{"id":"one","status":"completed"},{"id":"two","status":"interrupted"},{"id":"three","status":"completed"}]}}'
            IFS= read -r request
            case "$request" in *'"limit":100'*) ;; *) exit 3;; esac
            printf '%s' '{"id":2,"result":"'
            printf '%01024d' 0
            printf '%s\n' '"}'
            IFS= read -r request
            case "$request" in *'"limit":50'*) ;; *) exit 4;; esac
            printf '%s\n' '{"id":3,"result":{"data":[{"turnId":"one","item":{"id":"first","type":"agentMessage","text":"one"}}],"nextCursor":"page-two"}}'
            IFS= read -r request
            case "$request" in *'"cursor":"page-two"'*) ;; *) exit 5;; esac
            printf '%s\n' '{"id":4,"result":{"data":[{"turnId":"three","item":{"id":"last","type":"agentMessage","text":"three"}}]}}'
            cat >/dev/null
        "#]);
        let connection = Connection::launch(mock, 512).unwrap();
        let rows = read(
            &connection.caller,
            &json!({"id":"thread","historyMode":"paginated"}),
        )
        .await
        .unwrap()
        .rows;
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].message.as_deref(), Some("first"));
        assert_eq!(
            rows[1].item,
            json!({"type":"turn_outcome","outcome":"interrupted"})
        );
        assert_eq!(rows[1].turn.as_deref(), Some("two"));
        assert_eq!(rows[2].message.as_deref(), Some("last"));
        connection.close().await;
    }
}
