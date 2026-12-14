//! How full a Claude session's context window is, from its requests as they stream.
use serde_json::{Map, Value, json};

const INPUT: [&str; 3] = [
    "input_tokens",
    "cache_creation_input_tokens",
    "cache_read_input_tokens",
];

#[derive(Default)]
pub(super) struct ClaudeUsage {
    /// What the Pane was last told: the turn's tokens, the cost and the window.
    reported: Map<String, Value>,
    /// The input of the main conversation's current request, as its counters arrive.
    input: Option<[u64; 3]>,
    /// The model the session runs, which a result's windows are keyed by.
    model: Option<String>,
    /// How often the stream changed what the window holds; an answer asked for before is older.
    revision: u64,
    /// The turn compacted the conversation and has sent no request since.
    compacted: bool,
}

impl ClaudeUsage {
    pub(super) fn report(&self) -> Value {
        Value::Object(self.reported.clone())
    }

    pub(super) fn revision(&self) -> u64 {
        self.revision
    }

    pub(super) fn runs(&mut self, model: &Value) {
        if let Some(model) = model.as_str() {
            self.model = Some(model.into());
        }
    }

    /// A Messages API stream event of the main conversation; whether it changed the report.
    pub(super) fn stream(&mut self, event: &Value) -> bool {
        let (usage, output) = match event["type"].as_str() {
            Some("message_start") => {
                let usage = &event["message"]["usage"];
                if !usage["input_tokens"].is_u64() {
                    return false;
                }
                self.input = Some([0; 3]);
                self.compacted = false;
                (usage, 0)
            }
            Some("message_delta") => {
                let Some(output) = event["usage"]["output_tokens"].as_u64() else {
                    return false;
                };
                (&event["usage"], output)
            }
            _ => return false,
        };
        let Some(input) = self.input.as_mut() else {
            return false;
        };
        // A delta's counters are the request's totals so far; one it leaves out stands.
        for (counter, field) in input.iter_mut().zip(INPUT) {
            if let Some(count) = usage[field].as_u64() {
                *counter = count;
            }
        }
        let used = input.iter().fold(output, |sum, count| sum + count);
        self.revision += 1;
        self.put("contextWindowUsedTokens", (used > 0).then_some(used))
    }

    /// Claude Code's own account of the window (`get_context_usage`), asked for at `revision`. When
    /// a request streamed since, its counters are newer and only the window's size is taken.
    pub(super) fn window(&mut self, answer: &Value, revision: u64) -> bool {
        let size = answer["rawMaxTokens"]
            .as_u64()
            .or_else(|| answer["maxTokens"].as_u64());
        let mut changed = self.put("contextWindowMaxTokens", size.filter(|size| *size > 0));
        if revision == self.revision {
            let used = if answer["apiUsage"].is_object() {
                tokens(&answer["apiUsage"])
            } else {
                answer["totalTokens"].as_u64()
            };
            changed |= self.put("contextWindowUsedTokens", used.filter(|used| *used > 0));
        }
        changed
    }

    /// A compaction left `tokens` in the window, or an amount Claude Code did not say.
    pub(super) fn compacted(&mut self, tokens: Option<u64>) -> bool {
        self.input = None;
        self.compacted = true;
        self.revision += 1;
        if tokens.is_none() {
            return self.reported.remove("contextWindowUsedTokens").is_some();
        }
        self.put("contextWindowUsedTokens", tokens)
    }

    pub(super) fn result(&mut self, frame: &Value) {
        let usage = &frame["usage"];
        self.put("inputTokens", usage["input_tokens"].as_u64());
        self.put("outputTokens", usage["output_tokens"].as_u64());
        self.put(
            "cachedInputTokens",
            usage["cache_read_input_tokens"].as_u64(),
        );
        if let Some(cost) = frame["total_cost_usd"].as_f64() {
            self.reported.insert("totalCostUsd".into(), json!(cost));
        }
        // `modelUsage` adds up every model of the session; only the running one names this window.
        if let Some(model) = &self.model {
            let size = frame["modelUsage"][model.as_str()]["contextWindow"].as_u64();
            self.put("contextWindowMaxTokens", size.filter(|size| *size > 0));
        }
        // A gateway that streams no counters still reports its last request here.
        if self.input.is_none()
            && !std::mem::take(&mut self.compacted)
            && let Some(last) = usage["iterations"]
                .as_array()
                .and_then(|requests| requests.last())
        {
            self.put("contextWindowUsedTokens", tokens(last));
        }
    }

    fn put(&mut self, field: &str, value: Option<u64>) -> bool {
        let Some(value) = value else { return false };
        let value = json!(value);
        if self.reported.get(field) == Some(&value) {
            return false;
        }
        self.reported.insert(field.into(), value);
        true
    }
}

/// The tokens of a request's usage: all of its input and its output.
pub(super) fn tokens(usage: &Value) -> Option<u64> {
    let counts = INPUT
        .into_iter()
        .chain(["output_tokens"])
        .filter_map(|field| usage[field].as_u64())
        .collect::<Vec<_>>();
    (!counts.is_empty()).then(|| counts.into_iter().fold(0, u64::saturating_add))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_window_fills_while_a_request_streams() {
        let mut usage = ClaudeUsage::default();
        assert!(usage.window(
            &json!({"rawMaxTokens":1_000_000,"totalTokens":5_000,"apiUsage":null}),
            0
        ));
        assert!(usage.stream(
            &json!({"type":"message_start","message":{"usage":{"input_tokens":20,
            "cache_read_input_tokens":30_000,"cache_creation_input_tokens":500}}})
        ));
        assert_eq!(usage.report()["contextWindowUsedTokens"], 30_520);
        assert!(usage.stream(&json!({"type":"message_delta","usage":{"output_tokens":77}})));
        assert_eq!(usage.report()["contextWindowUsedTokens"], 30_597);
        assert_eq!(usage.report()["contextWindowMaxTokens"], 1_000_000);
        // A gateway that knows its input only at the end.
        assert!(usage.stream(
            &json!({"type":"message_delta","usage":{"input_tokens":120,"output_tokens":80}})
        ));
        assert_eq!(usage.report()["contextWindowUsedTokens"], 30_700);
    }

    #[test]
    fn a_result_names_the_running_models_window_and_keeps_the_last_request() {
        let mut usage = ClaudeUsage::default();
        usage.runs(&json!("claude-opus-5-5"));
        usage.stream(&json!({"type":"message_start","message":{"usage":{"input_tokens":100}}}));
        usage.result(&json!({"total_cost_usd":0.5,
            "usage":{"input_tokens":40,"output_tokens":154,"cache_read_input_tokens":60_000},
            "modelUsage":{"claude-haiku-4-5":{"contextWindow":200_000},"claude-opus-5-5":{"contextWindow":1_000_000}}}));
        let report = usage.report();
        assert_eq!(report["contextWindowMaxTokens"], 1_000_000);
        assert_eq!(report["contextWindowUsedTokens"], 100);
        assert_eq!(report["totalCostUsd"], 0.5);
        assert_eq!(report["cachedInputTokens"], 60_000);
    }

    #[test]
    fn a_compaction_replaces_what_the_window_held() {
        let mut usage = ClaudeUsage::default();
        usage.window(
            &json!({"rawMaxTokens":200_000,"apiUsage":{"input_tokens":150_000}}),
            0,
        );
        assert!(usage.compacted(Some(9_000)));
        assert_eq!(usage.report()["contextWindowUsedTokens"], 9_000);
        assert!(usage.compacted(None));
        assert_eq!(usage.report()["contextWindowUsedTokens"], Value::Null);
    }

    #[test]
    fn an_answer_older_than_a_request_only_sizes_the_window() {
        let mut usage = ClaudeUsage::default();
        usage.stream(&json!({"type":"message_start","message":{"usage":{"input_tokens":900}}}));
        usage.window(
            &json!({"rawMaxTokens":200_000,"apiUsage":{"input_tokens":5}}),
            0,
        );
        assert_eq!(usage.report()["contextWindowUsedTokens"], 900);
        assert_eq!(usage.report()["contextWindowMaxTokens"], 200_000);
    }
}
