//! Find commands still running after their owning Codex turn.
use super::codex_live::reply_result;
use crate::{
    error::{DaemonError, DaemonResult},
    provider_rpc::Caller,
};
use serde_json::{Value, json};
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    time::Duration,
};
use stoa_protocol::AgentBackgroundTask;

const LIMIT: Duration = Duration::from_secs(10);
pub(super) const RECHECK: Duration = Duration::from_secs(5);

#[derive(Clone, Default)]
pub(super) struct Foreground(HashMap<String, Commands>);

#[derive(Clone, Default)]
struct Commands {
    turn: Option<String>,
    item_ids: HashSet<String>,
    process_ids: HashSet<String>,
}

impl Foreground {
    pub(super) fn observe(&mut self, thread: &str, frame: &Value) -> bool {
        let item = &frame["params"]["item"];
        match frame["method"].as_str() {
            Some("turn/completed") => self.0.remove(thread).is_some(),
            Some("item/started") if item["type"] == "commandExecution" => {
                let commands = self.0.entry(thread.into()).or_default();
                let turn = frame["params"]["turnId"].as_str();
                if commands.turn.as_deref() != turn {
                    *commands = Commands {
                        turn: turn.map(str::to_owned),
                        ..Commands::default()
                    };
                }
                if let Some(id) = item["id"].as_str() {
                    commands.item_ids.insert(id.into());
                }
                if let Some(id) = item["processId"].as_str() {
                    commands.process_ids.insert(id.into());
                }
                true
            }
            Some("item/completed") if item["type"] == "commandExecution" => {
                if item["status"] == "completed"
                    && let Some(id) = item["processId"].as_str()
                    && let Some(commands) = self.0.get_mut(thread)
                    && commands.turn.as_deref() == frame["params"]["turnId"].as_str()
                {
                    commands.process_ids.remove(id);
                }
                true
            }
            _ => false,
        }
    }

    pub(super) async fn stop_interrupted(&self, caller: &Caller, thread: &str, turn: &str) {
        let Some(commands) = self
            .0
            .get(thread)
            .filter(|commands| commands.turn.as_deref() == Some(turn))
        else {
            return;
        };
        futures_util::future::join_all(commands.process_ids.iter().map(|process| async move {
            if let Err(error) = ask(
                caller,
                "thread/backgroundTerminals/terminate",
                json!({
                    "threadId":thread,"processId":process,
                }),
            )
            .await
            {
                tracing::debug!(%error,"Could not stop a Codex terminal from the interrupted turn");
            }
        }))
        .await;
    }

    fn owns(&self, thread: &str, item: &Value, process: &str) -> bool {
        self.0.get(thread).is_some_and(|running| {
            running.process_ids.contains(process)
                || item["itemId"]
                    .as_str()
                    .is_some_and(|id| running.item_ids.contains(id))
        })
    }
}

pub(super) async fn inventory(
    caller: &Caller,
    root: &str,
    foreground: &Foreground,
) -> DaemonResult<Vec<AgentBackgroundTask>> {
    tokio::time::timeout(LIMIT, async {
        let loaded = ask(caller, "thread/loaded/list", json!({})).await?;
        let ids = loaded["data"].as_array().ok_or_else(invalid)?;
        let mut threads = BTreeSet::from([root]);
        for id in ids {
            threads.insert(id.as_str().ok_or_else(invalid)?);
        }
        let mut tasks = Vec::new();
        for thread in threads {
            let mut cursor = Value::Null;
            let mut visited = HashSet::new();
            loop {
                let reply = ask(
                    caller,
                    "thread/backgroundTerminals/list",
                    json!({"threadId":thread,"cursor":cursor}),
                )
                .await?;
                for item in reply["data"].as_array().ok_or_else(invalid)? {
                    let process = item["processId"]
                        .as_str()
                        .filter(|id| !id.is_empty())
                        .ok_or_else(invalid)?;
                    let command = item["command"].as_str().ok_or_else(invalid)?;
                    if !foreground.owns(thread, item, process) {
                        tasks.push(AgentBackgroundTask {
                            id: serde_json::to_string(&[thread, process])?,
                            kind: "shell".into(),
                            description: command.into(),
                        });
                    }
                }
                match reply.get("nextCursor") {
                    Some(Value::Null) => break,
                    Some(Value::String(next)) if visited.insert(next.clone()) => {
                        cursor = json!(next)
                    }
                    _ => return Err(invalid()),
                }
            }
        }
        tasks.sort_by(|left, right| left.id.cmp(&right.id));
        tasks.dedup_by(|left, right| left.id == right.id);
        Ok(tasks)
    })
    .await
    .map_err(|_| {
        DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.codex.backgroundTimeout"
        ))
    })?
}

async fn ask(caller: &Caller, method: &str, args: Value) -> DaemonResult<Value> {
    reply_result(caller.request(method, args, LIMIT).await?)
}

fn invalid() -> DaemonError {
    DaemonError::said(stoa_protocol::agent_text!(
        "daemonAgents.codex.backgroundUnreadable"
    ))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::provider_rpc::Connection;

    #[tokio::test]
    async fn inventories_foreground_and_background_processes_across_threads() {
        let mut cmd = crate::process::async_command("/bin/sh");
        cmd.args(["-c",r#"
            IFS= read -r request
            case "$request" in *'"method":"thread/loaded/list"'*) ;; *) exit 2;; esac
            printf '%s\n' '{"id":1,"result":{"data":["root","child"]}}'
            IFS= read -r request
            case "$request" in *'"threadId":"child"'*) ;; *) exit 3;; esac
            printf '%s\n' '{"id":2,"result":{"data":[{"processId":"p-child","command":"child-command"}],"nextCursor":null}}'
            IFS= read -r request
            case "$request" in *'"threadId":"root"'*) ;; *) exit 4;; esac
            printf '%s\n' '{"id":3,"result":{"data":[{"itemId":"current","processId":"p-now","command":"foreground"}],"nextCursor":"next"}}'
            IFS= read -r request
            case "$request" in *'"cursor":"next"'*) ;; *) exit 5;; esac
            printf '%s\n' '{"id":4,"result":{"data":[{"itemId":"before","processId":"older","command":"root-background"}],"nextCursor":null}}'
            cat >/dev/null
        "#]);
        let connection = Connection::launch(cmd, 1024).unwrap();
        let mut foreground = Foreground::default();
        assert!(foreground.observe(
            "root",
            &json!({"method":"item/started","params":{"item":{
                "type":"commandExecution","id":"current","processId":"p-now",
            }}})
        ));
        let tasks = inventory(&connection.caller, "root", &foreground)
            .await
            .unwrap();
        assert_eq!(
            tasks
                .iter()
                .map(|task| task.description.as_str())
                .collect::<Vec<_>>(),
            ["child-command", "root-background"]
        );
        connection.close().await;
    }
}
