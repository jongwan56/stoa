//! The Host's retained conversation. Display anchors stay stable when a
//! later frame completes a tool call or extends a streamed message.
use super::native_search::Search;
use crate::error::DaemonResult;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap};
use uuid::Uuid;

const DEFAULT_PAGE: usize = 200;

/// A turn's terminal disposition from a provider's own conversation record.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum RecordedOutcome {
    Failed,
    Interrupted,
}

impl RecordedOutcome {
    pub(super) fn item(self) -> Value {
        json!({"type":"turn_outcome","outcome":self})
    }
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
struct SeqRange {
    start_seq: u64,
    end_seq: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    seq: u64,
    seq_start: u64,
    seq_end: u64,
    timestamp: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    turn_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    provider_message_id: Option<String>,
    source_seq_ranges: Vec<SeqRange>,
    collapsed: Vec<&'static str>,
    item: Value,
}

struct Coverage {
    first: usize,
    end: u64,
}

/// Source order is indexed separately from display order. A late tool
/// completion belongs to an earlier display row.
pub(super) struct Timeline {
    rows: Vec<Row>,
    sources: Vec<(SeqRange, usize)>,
    coverage: Vec<Coverage>,
    identities: HashMap<String, usize>,
    epoch: Uuid,
    next: u64,
}

impl Default for Timeline {
    fn default() -> Self {
        Self {
            rows: Vec::new(),
            sources: Vec::new(),
            coverage: Vec::new(),
            identities: HashMap::new(),
            epoch: Uuid::new_v4(),
            next: 1,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PageQuery {
    #[serde(default)]
    direction: Direction,
    cursor: Option<Cursor>,
    #[serde(default = "default_limit")]
    limit: usize,
    #[serde(default)]
    whole_turns: bool,
}

impl Default for PageQuery {
    fn default() -> Self {
        Self {
            direction: Direction::Tail,
            cursor: None,
            limit: DEFAULT_PAGE,
            whole_turns: false,
        }
    }
}

impl PageQuery {
    pub(super) fn snapshot() -> Self {
        Self {
            whole_turns: true,
            ..Self::default()
        }
    }
}

fn default_limit() -> usize {
    DEFAULT_PAGE
}

#[derive(Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Direction {
    #[default]
    Tail,
    Before,
    After,
}

#[derive(Deserialize)]
struct Cursor {
    epoch: String,
    seq: i64,
}

pub(super) struct ForkTarget {
    /// The assistant message ID at the selected boundary row, when the provider gave one.
    pub message_id: Option<String>,
    /// Whether any later turn starts after the selected boundary row.
    pub has_later_turn: bool,
}

impl Timeline {
    pub(super) fn is_empty(&self) -> bool {
        self.rows.is_empty()
    }

    pub(super) fn epoch(&self) -> Uuid {
        self.epoch
    }

    pub(super) async fn search(&self, query: &str, cursor: u64) -> DaemonResult<Value> {
        let mut locations = Vec::<Value>::new();
        let mut next = Value::Null;
        if let Some(search) = Search::new(query)? {
            for (index, row) in self.rows.iter().enumerate() {
                if index % 64 == 0 {
                    tokio::task::yield_now().await;
                }
                if row.seq_end <= cursor {
                    continue;
                }
                let role = match row.item["type"].as_str() {
                    Some("user_message") => "user",
                    Some("assistant_message") => "assistant",
                    _ => continue,
                };
                let Some(text) = row.item["text"].as_str() else {
                    continue;
                };
                let count = search.matches(text, role == "assistant");
                if count == 0 {
                    continue;
                }
                if locations.len() == DEFAULT_PAGE {
                    next = locations[DEFAULT_PAGE - 1]["seq"].clone();
                    break;
                }
                locations.push(json!({"seq":row.seq_end,"role":role,"count":count}));
            }
        }
        Ok(json!({"epoch":self.epoch,"locations":locations,"nextCursor":next,"error":null}))
    }

    pub(super) fn last_reply(&self, turn: &str) -> Option<&str> {
        self.rows.iter().rev().find_map(|row| {
            if row.turn_id.as_deref() == Some(turn) && row.item["type"] == "assistant_message" {
                row.item["text"].as_str()
            } else {
                None
            }
        })
    }

    /// The turn that `message` started, or `Err` when the message joined a turn already
    /// running (a steer) and so started none.
    pub(super) fn message_turn(&self, message: &str) -> Option<Result<&str, ()>> {
        let index = self.rows.iter().position(|row| {
            row.item["type"] == "user_message"
                && (row.provider_message_id.as_deref() == Some(message)
                    || row.item["messageId"] == message)
        })?;
        let turn = self.rows[index].turn_id.as_deref()?;
        let steer = self.rows[..index]
            .iter()
            .any(|row| row.item["type"] == "user_message" && row.turn_id.as_deref() == Some(turn));
        Some(if steer { Err(()) } else { Ok(turn) })
    }

    pub(super) fn bind_provider_prompt(
        &mut self,
        turn: &str,
        provider_message: &str,
    ) -> Option<String> {
        if self
            .rows
            .iter()
            .any(|row| row.provider_message_id.as_deref() == Some(provider_message))
        {
            return None;
        }
        let row = self.rows.iter_mut().find(|row| {
            row.item["type"] == "user_message"
                && row.turn_id.as_deref() == Some(turn)
                && row.provider_message_id.is_none()
                && row.item["clientMessageId"].is_string()
        })?;
        row.provider_message_id = Some(provider_message.into());
        row.item["clientMessageId"].as_str().map(str::to_owned)
    }

    pub(super) fn provider_prompt_id<'a>(&'a self, message: &'a str) -> &'a str {
        self.rows
            .iter()
            .filter(|row| {
                row.item["type"] == "user_message"
                    && (row.item["messageId"] == message || row.item["clientMessageId"] == message)
            })
            .find_map(|row| row.provider_message_id.as_deref())
            .unwrap_or(message)
    }

    pub(super) fn fork_boundary(&self, boundary: &Value) -> Result<Option<String>, ()> {
        let Some(selected) = self.fork_end(boundary)? else {
            return Ok(None);
        };
        Ok(self
            .rows
            .iter()
            .find(|row| {
                row.seq_start > selected.seq_end
                    && row.item["type"] == "user_message"
                    && row.turn_id != selected.turn_id
            })
            .and_then(|row| row.turn_id.clone()))
    }

    pub(super) fn fork_target(&self, boundary: &Value) -> Result<Option<ForkTarget>, ()> {
        let Some(selected) = self.fork_end(boundary)? else {
            return Ok(None);
        };
        let message_id = selected.item["messageId"]
            .as_str()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_owned);
        let has_later_turn = self.rows.iter().any(|row| {
            row.seq_start > selected.seq_end
                && (row.turn_id != selected.turn_id
                    || matches!(
                        row.item["type"].as_str(),
                        Some("user_message" | "assistant_message" | "tool_call")
                    ))
        });
        Ok(Some(ForkTarget {
            message_id,
            has_later_turn,
        }))
    }

    pub(super) fn prompt_after(&self, boundary: &Value) -> Result<Option<String>, ()> {
        let Some(selected) = self.fork_end(boundary)? else {
            return Ok(None);
        };
        Ok(self
            .rows
            .iter()
            .filter(|row| row.seq_start > selected.seq_end && row.item["type"] == "user_message")
            .find_map(|row| {
                row.provider_message_id
                    .as_deref()
                    .or_else(|| row.item["messageId"].as_str())
            })
            .map(str::to_owned))
    }

    fn fork_end(&self, boundary: &Value) -> Result<Option<&Row>, ()> {
        let cursor = &boundary["boundaryCursor"];
        let selected = if !cursor.is_null() {
            if cursor["epoch"] != self.epoch.to_string() {
                return Err(());
            }
            self.rows.iter().find(|row| cursor["seq"] == row.seq_end)
        } else if let Some(id) = boundary["boundaryMessageId"]
            .as_str()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        {
            self.rows
                .iter()
                .rfind(|row| row.item["type"] == "assistant_message" && row.item["messageId"] == id)
        } else {
            return Ok(None);
        }
        .ok_or(())?;
        Ok(Some(selected))
    }

    /// Return the raw row for the live event. A subsequent page returns the
    /// folded row and the source ranges that went into it.
    pub(super) fn append(
        &mut self,
        item: Value,
        timestamp: Option<String>,
        turn: Option<&str>,
        provider_message: Option<&str>,
    ) -> Option<Value> {
        if self.has_outcome(&item, turn) {
            return None;
        }
        let seq = self.next;
        self.next += 1;
        let mut live = json!({"seq":seq,"timestamp":timestamp,"item":item});
        if let Some(turn) = turn {
            live["turnId"] = json!(turn);
        }
        if let Some(id) = provider_message {
            live["providerMessageId"] = json!(id);
        }
        self.fold(seq, item, timestamp, turn, provider_message);
        Some(live)
    }

    pub(super) fn has_outcome(&self, item: &Value, turn: Option<&str>) -> bool {
        outcome_identity(item, turn).is_some_and(|key| self.identities.contains_key(&key))
    }

    fn fold(
        &mut self,
        seq: u64,
        item: Value,
        timestamp: Option<String>,
        turn: Option<&str>,
        provider_message: Option<&str>,
    ) {
        let identity = outcome_identity(&item, turn).or_else(|| identity(&item));
        let matching = identity
            .as_ref()
            .and_then(|key| self.identities.get(key).copied())
            .filter(|index| {
                let row = &self.rows[*index];
                item["type"] == "plugin"
                    || (item["type"] == "tool_call" && row.turn_id.as_deref() == turn)
                    || (item["type"] == "compaction"
                        && item["status"] == "completed"
                        && row.item["status"] == "loading")
            });
        let index = if let Some(index) = matching {
            let row = &mut self.rows[index];
            match item["type"].as_str() {
                Some("tool_call") => merge_tool_call(&mut row.item, item),
                _ => row.item = item,
            }
            let collapse = if row.item["type"] == "tool_call" {
                "tool_lifecycle"
            } else {
                "identity"
            };
            row.extend(seq, timestamp, collapse);
            self.extend_coverage(index);
            index
        } else if let Some(previous) = self.rows.last_mut()
            && previous.seq_end + 1 == seq
            && previous.turn_id.as_deref() == turn
            && let Some(collapse) = merge_text(&mut previous.item, &item)
        {
            previous.extend(seq, timestamp, collapse);
            let index = self.rows.len() - 1;
            self.extend_coverage(index);
            index
        } else {
            let index = self.rows.len();
            if let Some(identity) = identity {
                self.identities.insert(identity, index);
            }
            self.rows.push(Row {
                seq,
                seq_start: seq,
                seq_end: seq,
                timestamp,
                turn_id: turn.map(str::to_owned),
                provider_message_id: provider_message.map(str::to_owned),
                source_seq_ranges: vec![SeqRange {
                    start_seq: seq,
                    end_seq: seq,
                }],
                collapsed: Vec::new(),
                item,
            });
            self.coverage.push(Coverage {
                first: index,
                end: seq,
            });
            index
        };
        if let Some((range, owner)) = self.sources.last_mut()
            && *owner == index
            && range.end_seq + 1 == seq
        {
            range.end_seq = seq;
        } else {
            self.sources.push((
                SeqRange {
                    start_seq: seq,
                    end_seq: seq,
                },
                index,
            ));
        }
    }

    fn span(&self, index: usize) -> usize {
        self.coverage
            .partition_point(|span| span.first <= index)
            .saturating_sub(1)
    }

    fn extend_coverage(&mut self, index: usize) {
        let span_index = self.span(index);
        let mut end = self.coverage[span_index].end.max(self.rows[index].seq_end);
        let mut next = span_index + 1;
        while let Some(span) = self.coverage.get(next) {
            if self.rows[span.first].seq_start > end {
                break;
            }
            end = end.max(span.end);
            next += 1;
        }
        self.coverage[span_index].end = end;
        self.coverage.drain(span_index + 1..next);
    }

    fn whole_turn_start(&self, mut start: usize) -> usize {
        loop {
            while start > 0 && continues_turn(&self.rows[start - 1], &self.rows[start]) {
                start -= 1;
            }
            let first = self.coverage[self.span(start)].first;
            if first == start {
                return start;
            }
            start = first;
        }
    }

    pub(super) fn page(&self, query: &PageQuery) -> Value {
        let min = self.rows.first().map_or(0, |row| row.seq_start);
        let max = self.next - 1;
        let stale = query
            .cursor
            .as_ref()
            .is_some_and(|cursor| cursor.epoch != self.epoch.to_string());
        let cursor = query.cursor.as_ref().map(|cursor| cursor.seq);
        let gap = !stale
            && query.direction == Direction::After
            && min != 0
            && cursor.is_some_and(|seq| seq < min as i64 - 1);
        let reset = stale || gap;
        let direction = if reset {
            Direction::Tail
        } else {
            query.direction
        };
        let (indexes, start, end, older, newer) = if self.rows.is_empty() {
            (Vec::new(), None, None, false, false)
        } else {
            match direction {
                Direction::Tail => {
                    let requested = if query.limit == 0 {
                        0
                    } else {
                        self.rows.len().saturating_sub(query.limit)
                    };
                    let covered = self.coverage[self.span(requested)].first;
                    let first = if query.whole_turns {
                        self.whole_turn_start(covered)
                    } else {
                        covered
                    };
                    (
                        (first..self.rows.len()).collect(),
                        Some(self.rows[first].seq_start),
                        Some(max),
                        first > 0,
                        false,
                    )
                }
                Direction::Before => {
                    let boundary = cursor
                        .unwrap_or(max as i64 + 1)
                        .saturating_sub(1)
                        .min(max as i64);
                    if boundary < min as i64 {
                        (Vec::new(), None, None, false, true)
                    } else {
                        let mut last = self
                            .rows
                            .partition_point(|row| row.seq_start <= boundary as u64);
                        let requested = if query.limit == 0 {
                            0
                        } else {
                            last.saturating_sub(query.limit)
                        };
                        let first = if query.whole_turns {
                            self.whole_turn_start(requested)
                        } else {
                            requested
                        };
                        if query.whole_turns {
                            while last < self.rows.len()
                                && continues_turn(&self.rows[last - 1], &self.rows[last])
                            {
                                last += 1;
                            }
                        }
                        let end = if query.whole_turns {
                            self.rows.get(last).map_or(max, |row| row.seq_start - 1)
                        } else {
                            boundary as u64
                        };
                        (
                            (first..last).collect(),
                            Some(self.rows[first].seq_start),
                            Some(end),
                            first > 0,
                            end < max,
                        )
                    }
                }
                Direction::After => {
                    let start = cursor
                        .unwrap_or(min as i64 - 1)
                        .saturating_add(1)
                        .max(min as i64) as u64;
                    let from = self
                        .sources
                        .partition_point(|(range, _)| range.end_seq < start);
                    let mut items = BTreeSet::new();
                    for (_, row) in &self.sources[from..] {
                        items.insert(*row);
                        if query.limit > 0 && items.len() == query.limit {
                            break;
                        }
                    }
                    let mut end = start - 1;
                    for (range, row) in &self.sources[from..] {
                        if !items.contains(row) || range.start_seq > end + 1 {
                            break;
                        }
                        end = range.end_seq;
                    }
                    let end = (end >= start).then_some(end);
                    (
                        items.into_iter().collect(),
                        end.map(|_| start),
                        end,
                        start > min,
                        end.is_some_and(|end| end < max),
                    )
                }
            }
        };
        let rows: Vec<_> = indexes.into_iter().map(|index| &self.rows[index]).collect();
        json!({
            "epoch":self.epoch,"direction":query.direction,
            "reset":reset,"staleCursor":stale,"gap":gap,
            "window":{"minSeq":min,"maxSeq":max,"nextSeq":self.next},
            "hasOlder":older,"hasNewer":newer,"startSeq":start,"endSeq":end,"rows":rows,
        })
    }
}

impl Row {
    fn extend(&mut self, seq: u64, timestamp: Option<String>, collapse: &'static str) {
        if timestamp.is_some() {
            self.timestamp = timestamp;
        }
        self.seq = seq;
        self.seq_end = seq;
        if let Some(last) = self.source_seq_ranges.last_mut()
            && last.end_seq + 1 == seq
        {
            last.end_seq = seq;
        } else {
            self.source_seq_ranges.push(SeqRange {
                start_seq: seq,
                end_seq: seq,
            });
        }
        if !self.collapsed.contains(&collapse) {
            self.collapsed.push(collapse);
        }
    }
}

fn identity(item: &Value) -> Option<String> {
    match item["type"].as_str() {
        Some("tool_call") => item["callId"].as_str().map(str::to_owned),
        Some("compaction") => Some("\0compaction".into()),
        Some("plugin") => Some(format!(
            "{}/{}",
            item["pluginId"].as_str()?,
            item["id"].as_str()?
        )),
        _ => None,
    }
}

fn outcome_identity(item: &Value, turn: Option<&str>) -> Option<String> {
    if item["type"] != "turn_outcome" {
        return None;
    }
    Some(format!(
        "\0turn_outcome/{}/{}",
        turn.unwrap_or_default(),
        item["outcome"].as_str()?
    ))
}

fn merge_tool_call(previous: &mut Value, update: Value) {
    let Some(update) = update.as_object() else {
        return;
    };
    for (key, value) in update {
        match key.as_str() {
            "detail" if value["type"] == "unknown" && previous["detail"]["type"] != "unknown" => {}
            "metadata" if value.is_object() && previous["metadata"].is_object() => {
                previous["metadata"]
                    .as_object_mut()
                    .unwrap()
                    .extend(value.as_object().unwrap().clone());
            }
            _ => previous[key] = value.clone(),
        }
    }
    if matches!(update["status"].as_str(), Some("completed" | "canceled")) {
        previous["error"] = Value::Null;
    }
}

fn merge_text(previous: &mut Value, next: &Value) -> Option<&'static str> {
    if previous["type"] != next["type"] {
        return None;
    }
    let collapse = match next["type"].as_str()? {
        "reasoning" => "reasoning_merge",
        "assistant_message" if previous["messageId"] == next["messageId"] => "assistant_merge",
        _ => return None,
    };
    let chunk = next["text"].as_str()?;
    let mut text = match previous["text"].take() {
        Value::String(text) => text,
        _ => String::new(),
    };
    text.push_str(chunk);
    previous["text"] = Value::String(text);
    Some(collapse)
}

fn continues_turn(previous: &Row, next: &Row) -> bool {
    if let (Some(left), Some(right)) = (previous.turn_id.as_ref(), next.turn_id.as_ref()) {
        return left == right;
    }
    next.item["type"] != "user_message"
        && !(next.item["type"] == "tool_call"
            && (next.item.get("agentMessage").is_some() || next.item["name"] == "heartbeat"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_completion_expands_tail_without_skipping_an_interleaved_row() {
        let mut timeline = Timeline::default();
        timeline.append(
            json!({"type":"tool_call","callId":"run","status":"running","detail":{"type":"shell"}}),
            Some("a".into()),
            Some("one"),
            None,
        );
        timeline.append(
            json!({"type":"assistant_message","messageId":"response","text":"first"}),
            Some("b".into()),
            Some("one"),
            None,
        );
        timeline.append(json!({"type":"tool_call","callId":"run","status":"completed","detail":{"type":"unknown"}}), Some("c".into()), Some("one"), None);
        let tail = timeline.page(&serde_json::from_value(json!({"limit":1})).unwrap());
        assert_eq!(tail["rows"].as_array().unwrap().len(), 2);
        assert_eq!(tail["rows"][0]["item"]["detail"]["type"], "shell");
        assert_eq!(tail["rows"][0]["seq"], 3);
        let page = timeline.page(
            &serde_json::from_value(json!({
                "direction":"after","cursor":{"epoch":timeline.epoch(),"seq":0},"limit":1,
            }))
            .unwrap(),
        );
        assert_eq!(page["endSeq"], 1);
        assert_eq!(page["hasNewer"], true);
    }

    #[test]
    fn stale_epoch_resets_and_whole_turn_keeps_its_first_prompt() {
        let mut timeline = Timeline::default();
        timeline.append(
            json!({"type":"user_message","text":"Question"}),
            Some("a".into()),
            Some("one"),
            None,
        );
        for chunk in ["Sta", "ble"] {
            timeline.append(
                json!({"type":"assistant_message","messageId":"answer","text":chunk}),
                Some("b".into()),
                Some("one"),
                None,
            );
        }
        let page = timeline.page(&serde_json::from_value(json!({
            "direction":"after","cursor":{"epoch":"replaced","seq":100},"limit":1,"wholeTurns":true,
        })).unwrap());
        assert_eq!(page["staleCursor"], true);
        assert_eq!(page["startSeq"], 1);
        assert_eq!(page["rows"][1]["item"]["text"], "Stable");
    }

    #[test]
    fn fork_target_detects_assistant_initiated_later_turn() {
        let mut timeline = Timeline::default();
        timeline.append(
            json!({"type":"user_message","text":"Start"}),
            Some("a".into()),
            Some("turn-1"),
            None,
        );
        timeline.append(
            json!({"type":"assistant_message","messageId":"ans-1","text":"First"}),
            Some("b".into()),
            Some("turn-1"),
            None,
        );
        let at_tail = timeline
            .fork_target(&json!({"boundaryMessageId":"ans-1"}))
            .unwrap()
            .unwrap();
        assert_eq!(at_tail.message_id.as_deref(), Some("ans-1"));
        assert!(!at_tail.has_later_turn);

        // Background follow-up turn arrives with no user_message.
        timeline.append(
            json!({"type":"assistant_message","messageId":"ans-2","text":"Followup"}),
            Some("c".into()),
            Some("turn-2"),
            None,
        );
        let before_followup = timeline
            .fork_target(&json!({"boundaryMessageId":"ans-1"}))
            .unwrap()
            .unwrap();
        assert!(before_followup.has_later_turn);
    }
}
