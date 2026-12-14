//! A reconnect can name the last snapshot it applied. Reuse equal fields and timeline rows
//! from that immutable baseline; the new page still defines the exact order and membership.
use serde_json::{Value, json};
use std::collections::HashMap;
use uuid::Uuid;

pub(super) fn encode(state: &mut Value, base: Uuid, previous: &Value) {
    let epoch = previous.pointer("/timeline/epoch").and_then(Value::as_str);
    if epoch.is_none() || state.pointer("/timeline/epoch").and_then(Value::as_str) != epoch {
        return;
    }
    let Some(old_rows) = previous.pointer("/timeline/rows").and_then(Value::as_array) else {
        return;
    };
    let Some(rows) = state
        .pointer_mut("/timeline/rows")
        .and_then(Value::as_array_mut)
    else {
        return;
    };
    // Only an object row can be replaced by an index. Unknown future shapes use the full state.
    if !rows.iter().all(Value::is_object) {
        return;
    }
    let by_seq: HashMap<_, _> = old_rows
        .iter()
        .enumerate()
        .filter_map(|(i, row)| Some((row["seq"].as_u64()?, i)))
        .collect();
    for row in rows {
        if let Some(index) = row["seq"].as_u64().and_then(|seq| by_seq.get(&seq))
            && old_rows[*index] == *row
        {
            *row = json!(index);
        }
    }
    let fields = state.as_object_mut().expect("snapshot has a timeline");
    let mut reused = Vec::new();
    fields.retain(|key, value| {
        // The attach adds live events to the Host snapshot. They always travel fresh.
        if key != "events" && key != "timeline" && previous.get(key) == Some(value) {
            reused.push(key.clone());
            false
        } else {
            true
        }
    });
    *state = json!({"stoaSnapshotDelta":{"base":base, "reuse":reused, "state":state.take()}});
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_shifted_page_reuses_only_equal_rows_and_keeps_changes_and_new_events() {
        let old = json!({"agent":{"a":1},"old":true,"events":[],"timeline":{"epoch":"e","rows":[{"seq":1},{"seq":2,"text":"x".repeat(32768)},{"seq":3,"text":"old"}]}});
        let full = json!({"agent":{"a":1},"events":["new"],"timeline":{"epoch":"e","rows":[old["timeline"]["rows"][1],{"seq":3,"text":"new"}]}});
        let id = Uuid::new_v4();
        let mut sent = full.clone();
        encode(&mut sent, id, &old);
        assert_eq!(
            sent,
            json!({"stoaSnapshotDelta":{"base":id,"reuse":["agent"],"state":{"events":["new"],"timeline":{"epoch":"e","rows":[1,{"seq":3,"text":"new"}]}}}})
        );
        assert!(sent.to_string().len() < full.to_string().len() / 100);
        let mut changed = full.clone();
        changed["timeline"]["epoch"] = json!("other");
        let fresh = changed.clone();
        encode(&mut changed, id, &old);
        assert_eq!(changed, fresh);
    }
}
