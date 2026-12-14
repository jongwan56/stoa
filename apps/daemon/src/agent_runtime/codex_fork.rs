//! Fork a copy through Codex's own session operations.
use super::codex_live::reply_result;
use crate::{
    error::{DaemonError, DaemonResult},
    provider_rpc::Caller,
};
use serde_json::{Value, json};
use std::time::Duration;

const DEADLINE: Duration = Duration::from_secs(30);

pub(super) struct ForkRequest {
    pub params: Value,
    pub source: String,
    pub boundary: Option<String>,
}

impl ForkRequest {
    /// The copy's thread id.
    pub(super) async fn send(mut self, codex: Caller) -> DaemonResult<String> {
        self.params["threadId"] = json!(self.source);
        self.params["excludeTurns"] = json!(true);
        self.params["config"]["thread_unload_delay_secs"] = json!(0);
        if let Some(id) = self.boundary {
            self.params["beforeTurnId"] = json!(id);
        }
        let forked =
            ask(&codex, "thread/fork", self.params)
                .await
                .map_err(|error| match error {
                    // Codex names a turn of an old rollout without recording where it starts, and
                    // cannot cut a copy there.
                    DaemonError::Remote(message)
                        if message.contains("is not a persisted canonical turn") =>
                    {
                        DaemonError::said(stoa_protocol::agent_text!(
                            "daemonAgents.codex.forkLegacy"
                        ))
                    }
                    error => error,
                })?;
        let fork_id = copied_id(&forked, &self.source)?.to_owned();
        release_copy(&codex, &fork_id).await;
        Ok(fork_id)
    }
}

fn copied_id<'a>(reply: &'a Value, source: &str) -> DaemonResult<&'a str> {
    reply["thread"]["id"]
        .as_str()
        .filter(|id| !id.is_empty() && *id != source)
        .ok_or_else(|| {
            DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.codex.forkSameSession"
            ))
        })
}

async fn release_copy(codex: &Caller, id: &str) {
    if ask(codex, "thread/unsubscribe", json!({"threadId":id}))
        .await
        .is_err()
    {
        return;
    }
    for _ in 0..50 {
        let Ok(response) = ask(codex, "thread/loaded/list", json!({})).await else {
            return;
        };
        if !response["data"]
            .as_array()
            .is_some_and(|items| items.iter().any(|item| item == id))
        {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

async fn ask(codex: &Caller, method: &str, params: Value) -> DaemonResult<Value> {
    reply_result(codex.request(method, params, DEADLINE).await?)
}
