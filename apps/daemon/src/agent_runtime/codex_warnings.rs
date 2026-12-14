//! Warnings Codex shows in the terminal, including the usage notices in its conversation.
use serde_json::{Value, json};
use std::collections::HashMap;

#[derive(Default)]
pub(super) struct Warnings {
    entries: Vec<Value>,
    index: HashMap<String, usize>,
    started: bool,
    limits: RateLimits,
}

impl Warnings {
    pub(super) fn observe(&mut self, frame: &Value, thread: &str) -> Vec<Value> {
        let p = &frame["params"];
        if p["threadId"].as_str().is_some_and(|id| id != thread) {
            return Vec::new();
        }
        let mut events = Vec::new();
        let diagnostics = if self.started { "warning" } else { "startup" };
        let changed=match frame["method"].as_str() {
            Some("turn/started") => {
                self.started=true;
                false
            }
            Some("warning") => self.message(diagnostics, &p["message"], &Value::Null, None),
            Some("configWarning") => self.message(diagnostics, &p["summary"], &p["details"], None),
            Some("deprecationNotice") => self.message("deprecation", &p["summary"], &p["details"], None),
            Some("guardianWarning") if !p["message"].as_str().is_some_and(|message|message.starts_with("Automatic approval review approved (")) =>
                self.message("warning",&p["message"], &Value::Null, None),
            Some("autoApprovalReview/strictReviewRequired") => self.message("warning",
                &json!("This request requires additional safety checks, some tool calls might take extra time"),
                &Value::Null, Some(json!({"kind":"codex.warnings.strictReview"}))),
            Some("model/verification") if p["verifications"].as_array().is_some_and(|items|
                items.iter().any(|item|item=="trustedAccessForCyber")) => self.message("warning",
                &json!("Your conversations have multiple flags for possible cybersecurity risk. Responses may take longer because extra safety checks are on. To get authorized for security work, join the Trusted Access for Cyber program: https://chatgpt.com/cyber"),
                &Value::Null, Some(json!({"kind":"codex.warnings.trustedAccessForCyber"}))),
            Some("mcpServer/startupStatus/updated") => self.mcp(p),
            Some("account/updated") => {
                self.limits=RateLimits{plan:p["planType"].as_str().map(str::to_owned), ..RateLimits::default()};
                false
            }
            Some("account/rateLimits/updated") => {
                let mut changed=false;
                for (message, text) in self.limits.crossed(&p["rateLimits"]) {
                    changed |= self.message("warning",&json!(message),&Value::Null,Some(text.clone()));
                    events.push(json!({"type":"timeline","item":{"type":"notification","level":"warning","message":message,"messageText":text}}));
                }
                changed
            }
            _=>false,
        };
        if changed {
            events.push(json!({"type":"warnings","warnings":self.entries}));
        }
        events
    }

    fn message(
        &mut self,
        source: &str,
        summary: &Value,
        details: &Value,
        text: Option<Value>,
    ) -> bool {
        let Some(summary) = summary.as_str().filter(|value| !value.trim().is_empty()) else {
            return false;
        };
        let mut message = summary.to_owned();
        if let Some(details) = details.as_str().filter(|value| !value.is_empty()) {
            message.push_str(if source == "deprecation" { "\n" } else { ": " });
            message.push_str(details);
        }
        let mut detail = json!({"message":message});
        if let Some(text) = text {
            detail["text"] = text;
        }
        self.add(
            format!(
                "message:{}",
                if source == "deprecation" {
                    summary
                } else {
                    &message
                }
            ),
            json!({"source":source}),
            "details",
            detail,
        )
    }

    fn mcp(&mut self, params: &Value) -> bool {
        let Some(name) = params["name"].as_str() else {
            return false;
        };
        let report = match params["status"].as_str() {
            Some("failed") => json!({"status":"failed","error":params["error"].as_str(),
                "signInRequired":params["failureReason"]=="reauthenticationRequired"}),
            Some("cancelled") => json!({"status":"cancelled","error":null,"signInRequired":false}),
            _ => return false,
        };
        self.add(
            format!("mcp:{name}"),
            json!({"source":"mcpServer","server":name}),
            "reports",
            report,
        )
    }

    fn add(&mut self, key: String, mut entry: Value, list: &str, detail: Value) -> bool {
        if let Some(index) = self.index.get(&key) {
            let items = self.entries[*index][list]
                .as_array_mut()
                .expect("warning details");
            if items.contains(&detail) {
                return false;
            }
            items.push(detail);
        } else {
            self.index.insert(key, self.entries.len());
            entry[list] = json!([detail]);
            self.entries.push(entry);
        }
        true
    }
}

#[derive(Default)]
struct RateLimits {
    next: [usize; 2],
    plan: Option<String>,
    credits: HashMap<String, bool>,
    spend_control: bool,
    workspace_limit: bool,
}

impl RateLimits {
    fn crossed(&mut self, snapshot: &Value) -> Vec<(String, Value)> {
        let id = snapshot["limitId"]
            .as_str()
            .unwrap_or("codex")
            .to_ascii_lowercase();
        let credits = &snapshot["credits"];
        if let (Some(credits), Some(unlimited)) = (
            credits["hasCredits"].as_bool(),
            credits["unlimited"].as_bool(),
        ) {
            self.credits.insert(id.clone(), credits || unlimited);
        }
        if let Some(plan) = snapshot["planType"].as_str() {
            self.plan = Some(plan.into());
        }
        if id == "codex"
            && let Some(reached) = snapshot["spendControlReached"].as_bool()
        {
            self.spend_control = reached;
        }
        if let Some(reason) = snapshot["rateLimitReachedType"]
            .as_str()
            .filter(|reason| !reason.is_empty())
        {
            self.workspace_limit = matches!(
                reason,
                "workspace_owner_credits_depleted"
                    | "workspace_member_credits_depleted"
                    | "workspace_owner_usage_limit_reached"
                    | "workspace_member_usage_limit_reached"
            );
        }
        if id != "codex"
            || (!self.spend_control
                && !self.workspace_limit
                && self.credits.get(&id) == Some(&true))
            || ["primary", "secondary"]
                .iter()
                .any(|kind| snapshot[*kind]["usedPercent"].as_f64() == Some(100.0))
        {
            return Vec::new();
        }
        ["secondary","primary"].into_iter().enumerate().filter_map(|(index,kind)| {
            let window=&snapshot[kind];
            let used=window["usedPercent"].as_f64()?;
            let duration=window["windowDurationMins"].as_f64().and_then(window_name);
            let threshold=if duration==Some("5h")&&matches!(self.plan.as_deref(),Some("plus"|"team")){50}else{75};
            const LIMITS:[u32;4]=[50,75,90,95];
            let start=self.next[index];
            self.next[index]=start+LIMITS[start..].iter().take_while(|limit| used>=f64::from(**limit)).count();
            let reached=*LIMITS[start..self.next[index]].last().filter(|limit|**limit>=threshold)?;
            let remaining=100-reached;
            let label=duration.unwrap_or(if index==0 {"secondary usage"} else {"usage"});
            Some((format!("Heads up, you have less than {remaining}% of your {label} limit left."),
                json!({"kind":"codex.rateLimitWarning","params":{"remaining":remaining,"limit":duration.unwrap_or(if index==0 {"secondary"}else{"usage"})}})))
        }).collect()
    }
}

fn window_name(minutes: f64) -> Option<&'static str> {
    [
        ("5h", 300.0),
        ("daily", 1440.0),
        ("weekly", 10080.0),
        ("monthly", 43200.0),
        ("annual", 525600.0),
    ]
    .into_iter()
    .find_map(|(name, window)| ((minutes / window - 1.0).abs() <= 0.05).then_some(name))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_mcp_reports_and_usage_warnings_remain_scoped_and_deduplicated() {
        let mut warnings = Warnings::default();
        let startup = warnings.observe(
            &json!({"method":"configWarning","params":{"summary":"Configuration","details":"one"}}),
            "root",
        );
        assert_eq!(startup[0]["warnings"][0]["source"], "startup");
        let packet = json!({"method":"mcpServer/startupStatus/updated","params":{
            "threadId":"root","name":"docs","status":"failed","failureReason":"reauthenticationRequired",
        }});
        let mcp = warnings.observe(&packet, "root");
        assert_eq!(mcp[0]["warnings"][1]["reports"][0]["signInRequired"], true);
        assert!(warnings.observe(&packet, "root").is_empty());
        assert!(warnings.observe(&packet, "another").is_empty());
        let packet = json!({"method":"account/rateLimits/updated","params":{"rateLimits":{
            "planType":"plus","primary":{"windowDurationMins":300,"usedPercent":54},
            "secondary":{"windowDurationMins":10080,"usedPercent":92},
        }}});
        let usage = warnings.observe(&packet, "root");
        assert_eq!(
            usage[0]["item"]["messageText"]["params"],
            json!({"limit":"weekly","remaining":10})
        );
        assert_eq!(
            usage[1]["item"]["messageText"]["params"],
            json!({"limit":"5h","remaining":50})
        );
        assert!(warnings.observe(&packet, "root").is_empty());
    }
}
