//! Claude Code runs for Stoa's own features, the Assistant and generated titles, apart from every agent
//! session. They reach the model the way the Host's Claude Code does (its login and the settings
//! that route and pick the model: provider environment, default model and effort), but nothing of
//! them is kept (no session in the person's list) and none of the person's customizations take
//! part: Stoa's instructions replace Claude Code's, and CLAUDE.md, skills, plugins, hooks, output
//! styles and MCP servers stay off. Built-in tools are gone, so they read and change nothing on the
//! Host.
use super::*;
use crate::agent_runtime::claude_pipe::ClaudeProcess;
use std::{path::Path, process::Stdio, time::Duration};
use tokio::io::AsyncWriteExt;

/// What every run gets. `--safe-mode` turns off every customization (CLAUDE.md, skills, plugins,
/// hooks, the person's MCP servers, custom commands and agents, output styles) and keeps only the
/// login and model selection; `--strict-mcp-config` keeps only the servers Stoa passes; `--tools=`
/// takes away every built-in tool; `dontAsk` refuses whatever was not allowed instead of asking.
const ISOLATED: [&str; 5] = [
    "--no-session-persistence",
    "--safe-mode",
    "--strict-mcp-config",
    "--tools=",
    "--permission-mode=dontAsk",
];

/// The Host's Claude Code executable and environment
/// ([`stoa_executable`](crate::agent_runtime::native::stoa_executable)); every argument is
/// Stoa's own.
pub(super) struct StoaClaude {
    executable: std::path::PathBuf,
    env: ShellEnvironment,
}

impl StoaClaude {
    pub(super) async fn find(state: &Path) -> DaemonResult<Self> {
        let (executable, mut env) = crate::agent_runtime::native::stoa_executable(state, "claude")
            .await
            .ok_or_else(|| {
                DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.claude.unavailable"
                ))
            })?;
        env.insert(
            "CLAUDE_CODE_ENTRYPOINT".into(),
            crate::agent_runtime::claude_live::ENTRYPOINT.into(),
        );
        Ok(Self { executable, env })
    }

    fn arguments(
        &self,
        system: &str,
        model: Option<&str>,
        effort: Option<&str>,
        extra: &[String],
    ) -> Vec<String> {
        let mut arguments: Vec<String> = ISOLATED.map(str::to_owned).to_vec();
        arguments.extend(["--system-prompt".into(), system.into()]);
        if let Some(model) = model {
            arguments.push(format!("--model={model}"));
        }
        if let Some(effort) = effort {
            arguments.push(format!("--effort={effort}"));
        }
        arguments.extend_from_slice(extra);
        arguments
    }

    /// One answer in `schema`'s shape to `prompt`, without tools.
    pub(super) async fn structured(
        &self,
        cwd: &Path,
        system: &str,
        prompt: &str,
        schema: &Value,
        model: Option<&str>,
        effort: Option<&str>,
    ) -> DaemonResult<Value> {
        let arguments = self.arguments(
            system,
            model,
            effort,
            &[
                "--print".into(),
                "--output-format=json".into(),
                format!("--json-schema={schema}"),
            ],
        );
        let mut process = crate::process::async_command(&self.executable)
            .args(arguments)
            .env_clear()
            .envs(&self.env)
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        let mut stdin = process.stdin.take().ok_or_else(|| {
            DaemonError::said(stoa_protocol::agent_text!("daemonAgents.claude.sendFailed"))
        })?;
        stdin.write_all(prompt.as_bytes()).await?;
        drop(stdin);
        let output = tokio::time::timeout(Duration::from_secs(60), process.wait_with_output())
            .await
            .map_err(|_| {
                DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.claude.answerTimeout"
                ))
            })??;
        let result: Value = serde_json::from_slice(&output.stdout).map_err(|_| {
            DaemonError::said(stoa_protocol::agent_text!("daemonAgents.claude.noResult"))
        })?;
        // The answer's text stays out of the error, which the Daemon logs; its kind says enough.
        if result["is_error"] != false {
            return Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.claude.couldNotAnswer",
                kind = result["subtype"].as_str().unwrap_or("unknown")
            )));
        }
        Ok(result["structured_output"].clone())
    }

    /// A conversation that takes turns on standard input, with Stoa's in-process MCP server
    /// `stoa`, whose tools it may call without asking.
    pub(super) fn converse(
        &self,
        cwd: &Path,
        system: &str,
        model: Option<&str>,
        effort: Option<&str>,
    ) -> DaemonResult<ClaudeProcess> {
        let servers = json!({"mcpServers":{"stoa":{"type":"sdk","name":"stoa"}}});
        let arguments = self.arguments(
            system,
            model,
            effort,
            &[
                "--print".into(),
                "--input-format=stream-json".into(),
                "--output-format=stream-json".into(),
                "--verbose".into(),
                "--include-partial-messages".into(),
                format!("--mcp-config={servers}"),
                "--allowedTools=mcp__stoa".into(),
            ],
        );
        ClaudeProcess::launch(&self.executable, &arguments, cwd, &self.env)
    }
}
