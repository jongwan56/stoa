//! Conversations and status for a Pane's provider subagents.
use super::{
    live_state::HistoryRow,
    timeline::{PageQuery, Timeline},
};
use serde_json::{Value, json};
use std::collections::HashMap;
use stoa_domain::PaneId;

#[derive(Default)]
pub(super) struct Subagents {
    ordered: Vec<Child>,
    index: HashMap<String, usize>,
}

struct Child {
    descriptor: Value,
    timeline: Timeline,
}

impl Subagents {
    pub(super) fn upsert(
        &mut self,
        parent: PaneId,
        provider: &str,
        id: &str,
        patch: &Value,
        time: &str,
    ) -> Value {
        let slot = *self.index.entry(id.into()).or_insert_with(|| {
            let index = self.ordered.len();
            self.ordered.push(Child {
                descriptor: json!({
                    "id":id,"provider":provider,"parentAgentId":parent,"parentSubagentId":null,
                    "title":null,"description":null,"status":"running","createdAt":time,
                    "updatedAt":time,"toolCallId":null,"cwd":null,"subtitle":null,
                }),
                timeline: Timeline::default(),
            });
            index
        });
        let child = &mut self.ordered[slot];
        for key in [
            "parentSubagentId",
            "title",
            "description",
            "status",
            "toolCallId",
            "cwd",
            "subtitle",
            "titleText",
            "subtitleText",
        ] {
            if let Some(value) = patch.get(key) {
                child.descriptor[key] = value.clone();
            }
        }
        child.descriptor["updatedAt"] = json!(time);
        json!({"type":"upsert","subagent":child.descriptor})
    }

    pub(super) fn contains(&self, id: &str) -> bool {
        self.index.contains_key(id)
    }

    pub(super) fn needs_history(&self, id: &str) -> bool {
        self.index
            .get(id)
            .is_some_and(|slot| self.ordered[*slot].timeline.is_empty())
    }

    pub(super) fn ids(&self) -> Vec<String> {
        self.ordered
            .iter()
            .filter_map(|child| child.descriptor["id"].as_str().map(str::to_owned))
            .collect()
    }

    pub(super) fn fill(&mut self, id: &str, rows: Vec<HistoryRow>) {
        let Some(slot) = self.index.get(id).copied() else {
            return;
        };
        let timeline = &mut self.ordered[slot].timeline;
        *timeline = Timeline::default();
        let mut time: Option<String> = None;
        for row in rows {
            if let Some(stamp) = &row.time {
                time = Some(stamp.clone());
            }
            let stamp = if row.item["type"] == "turn_outcome" {
                row.time
            } else {
                time.clone()
            };
            timeline.append(row.item, stamp, row.turn.as_deref(), row.message.as_deref());
        }
    }

    pub(super) fn append(
        &mut self,
        parent: PaneId,
        provider: &str,
        id: &str,
        recorded: HistoryRow,
    ) -> Option<Value> {
        let child = self.ordered.get_mut(*self.index.get(id)?)?;
        let row = child.timeline.append(
            recorded.item,
            recorded.time,
            recorded.turn.as_deref(),
            recorded.message.as_deref(),
        )?;
        Some(json!({
            "type":"timeline","parentAgentId":parent,"subagentId":id,"provider":provider,
            "epoch":child.timeline.epoch(),"row":row,
        }))
    }

    pub(super) fn list(&self) -> Vec<&Value> {
        self.ordered.iter().map(|child| &child.descriptor).collect()
    }

    pub(super) fn running(&self) -> usize {
        self.ordered
            .iter()
            .filter(|child| child.descriptor["status"] == "running")
            .count()
    }

    pub(super) fn page(&self, id: &str, query: &PageQuery) -> Option<Value> {
        Some(self.ordered.get(*self.index.get(id)?)?.timeline.page(query))
    }

    pub(super) async fn search(
        &self,
        id: &str,
        query: &str,
        cursor: u64,
    ) -> crate::error::DaemonResult<Option<Value>> {
        let Some(index) = self.index.get(id) else {
            return Ok(None);
        };
        self.ordered[*index]
            .timeline
            .search(query, cursor)
            .await
            .map(Some)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn updating_a_title_keeps_the_status_and_conversation_of_the_child() {
        let pane = PaneId::new();
        let mut children = Subagents::default();
        children.upsert(
            pane,
            "claude",
            "child",
            &json!({"description":"A working child"}),
            "first",
        );
        children
            .append(
                pane,
                "claude",
                "child",
                HistoryRow {
                    item: json!({"type":"assistant_message","text":"done"}),
                    time: Some("second".into()),
                    message: None,
                    turn: None,
                },
            )
            .unwrap();
        children.upsert(
            pane,
            "claude",
            "child",
            &json!({"status":"completed"}),
            "third",
        );
        let named = children.upsert(pane, "claude", "child", &json!({"title":"Name"}), "fourth");
        assert_eq!(named["subagent"]["status"], "completed");
        assert_eq!(named["subagent"]["description"], "A working child");
        assert_eq!(
            children.page("child", &PageQuery::default()).unwrap()["rows"][0]["item"]["text"],
            "done"
        );
        assert_eq!(children.running(), 0);
    }
}
