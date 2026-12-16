//! Executes individual job runs: prompt rendering (zero Stoa instructions), optional Git
//! worktree isolation, and target dispatch (`open`, `pane`, `command`).
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use sqlx::SqlitePool;
use stoa_domain::{PaneId, TabId, WorkspaceId};
use stoa_protocol::{AgentDaemonMessage, AgentTurnState, agent_text};
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::{
    agent::{
        AgentManager, LocalPaneOpenPlacement, LocalPaneOpenRequest, LocalPaneSendRequest,
        LocalPaneSettings, LocalPaneStatus,
    },
    error::{DaemonError, DaemonResult, Message},
    jobs::{
        JobService,
        definition::{IsolationKind, JobTargetKind, LoadedJob},
        gate::run_shell_command,
        rpc::LocalJobPaneAnchor,
        store,
    },
};

const INLINE_PAYLOAD_LIMIT: usize = 32 * 1024;
const MAX_COMMAND_STDOUT_BYTES: usize = 256 * 1024;
const MAX_COMMAND_STDERR_BYTES: usize = 16 * 1024;
const DEFAULT_COMMAND_TIMEOUT: Duration = Duration::from_secs(3600);
const SUMMARY_MAX_CHARS: usize = 400;

#[derive(Clone, Debug, Default)]
pub struct TriggerPayload {
    pub kind: String,
    pub detail: Option<String>,
    pub gate_output: Option<String>,
    pub files: Vec<String>,
    pub webhook_body: Option<Vec<u8>>,
    pub webhook_headers: Option<BTreeMap<String, String>>,
    pub depth: u32,
}

#[derive(Clone, Debug)]
pub struct RunOutcome {
    pub state: &'static str, // "completed" | "failed"
    pub pane_id: Option<PaneId>,
    pub workspace_id: Option<WorkspaceId>,
    pub tab_id: Option<TabId>,
    pub worktree_path: Option<String>,
    pub exit_code: Option<i32>,
    pub summary: Option<String>,
    pub error: Option<Message>,
}

/// Renders the job's prompt body with raw trigger data and zero injected Stoa instructions.
/// If a substituted or appended payload exceeds 32 KiB, it is written under
/// `<job_state_dir>/payloads/run-<run_number>.txt` and the file path is passed instead.
pub fn render_prompt_body(
    template: &str,
    payload: &TriggerPayload,
    job_state_dir: &Path,
    run_number: i64,
) -> DaemonResult<String> {
    let gate_text = payload
        .gate_output
        .as_deref()
        .unwrap_or("")
        .trim_end_matches(['\r', '\n']);
    let files_text = payload.files.join("\n");
    let webhook_body_text = payload
        .webhook_body
        .as_deref()
        .map(|bytes| {
            String::from_utf8_lossy(bytes)
                .trim_end_matches(['\r', '\n'])
                .to_owned()
        })
        .unwrap_or_default();
    let webhook_headers_text = payload
        .webhook_headers
        .as_ref()
        .map(serde_json::to_string_pretty)
        .transpose()?
        .unwrap_or_default();
    let trigger_text = match &payload.detail {
        Some(detail) if !detail.is_empty() => format!("{}: {detail}", payload.kind),
        _ => payload.kind.clone(),
    };

    static PLACEHOLDER: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"\{\{(gate\.output|files|webhook\.body|webhook\.headers|trigger)\}\}")
            .unwrap()
    });
    if PLACEHOLDER.is_match(template) {
        let value = |text: &str, name: &str| spill_if_large(text, job_state_dir, run_number, name);
        let gate = value(gate_text, "gate")?;
        let files = value(&files_text, "files")?;
        let body = value(&webhook_body_text, "webhook")?;
        let headers = value(&webhook_headers_text, "webhook-headers")?;
        return Ok(PLACEHOLDER
            .replace_all(template, |captures: &regex::Captures<'_>| {
                match &captures[1] {
                    "gate.output" => gate.as_str(),
                    "files" => files.as_str(),
                    "webhook.body" => body.as_str(),
                    "webhook.headers" => headers.as_str(),
                    "trigger" => trigger_text.as_str(),
                    _ => unreachable!(),
                }
            })
            .into_owned());
    }

    // No explicit placeholders: append raw payload cleanly if any exists (no Stoa instructions).
    let mut extras = Vec::new();
    if !gate_text.trim().is_empty() {
        extras.push(gate_text.trim_end().to_owned());
    }
    if !files_text.trim().is_empty() {
        extras.push(files_text);
    }
    if !webhook_body_text.trim().is_empty() {
        extras.push(webhook_body_text.trim_end().to_owned());
    }
    if extras.is_empty() {
        return Ok(template.to_owned());
    }
    let combined = extras.join("\n\n");
    let attached = spill_if_large(&combined, job_state_dir, run_number, "payload")?;
    if template.trim().is_empty() {
        Ok(attached)
    } else {
        Ok(format!("{}\n\n{attached}", template.trim_end()))
    }
}

fn spill_if_large(
    text: &str,
    job_state_dir: &Path,
    run_number: i64,
    label: &str,
) -> DaemonResult<String> {
    if text.len() <= INLINE_PAYLOAD_LIMIT {
        return Ok(text.to_owned());
    }
    let dir = job_state_dir.join("payloads");
    std::fs::create_dir_all(&dir)?;
    let path = dir.join(format!("run-{run_number}-{label}.txt"));
    crate::files::atomic_write(&path, text.as_bytes(), false)?;
    Ok(path.to_string_lossy().into_owned())
}

/// Creates a detached Git worktree under `<job_state_dir>/worktrees/run-<run_number>`.
pub async fn create_worktree(
    repo_cwd: &Path,
    base: Option<&str>,
    job_state_dir: &Path,
    run_number: i64,
) -> DaemonResult<PathBuf> {
    let worktrees_dir = job_state_dir.join("worktrees");
    std::fs::create_dir_all(&worktrees_dir)?;
    let dest = worktrees_dir.join(format!("run-{run_number}"));
    let rev = base
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("HEAD");
    let search = crate::login_path::current().await;
    let output = crate::process::async_command("git")
        .current_dir(repo_cwd)
        .env("PATH", &search.path)
        .args(["worktree", "add", "--detach"])
        .arg(&dest)
        .arg(rev)
        .output()
        .await
        .map_err(|error| {
            DaemonError::said(agent_text!("daemon.jobs.run.worktreeFailed", error = error))
        })?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        return Err(DaemonError::said(agent_text!(
            "daemon.jobs.run.worktreeFailed",
            error = stderr
        )));
    }
    Ok(dest)
}

pub(super) async fn execute_job_run(
    service: &JobService,
    job: &LoadedJob,
    run_id: Uuid,
    run_number: i64,
    payload: &TriggerPayload,
    job_state_dir: &Path,
) -> RunOutcome {
    match job.front_matter.target {
        JobTargetKind::Open => {
            execute_open_target(service, job, run_id, run_number, payload, job_state_dir).await
        }
        JobTargetKind::Pane => {
            execute_pane_target(service, job, run_id, run_number, payload, job_state_dir).await
        }
        JobTargetKind::Command => {
            execute_command_target(
                &service.pool,
                job,
                run_id,
                run_number,
                payload,
                job_state_dir,
            )
            .await
        }
    }
}

async fn execute_open_target(
    service: &JobService,
    job: &LoadedJob,
    run_id: Uuid,
    run_number: i64,
    payload: &TriggerPayload,
    job_state_dir: &Path,
) -> RunOutcome {
    let (pool, agents) = (&service.pool, &service.agents);
    let base_cwd = PathBuf::from(
        job.front_matter
            .cwd
            .as_deref()
            .expect("validated open directory"),
    );
    let mut worktree_path = None;
    let exec_cwd = if job.front_matter.isolation == IsolationKind::Worktree {
        match create_worktree(
            &base_cwd,
            job.front_matter.base.as_deref(),
            job_state_dir,
            run_number,
        )
        .await
        {
            Ok(path) => {
                worktree_path = Some(path.to_string_lossy().into_owned());
                path
            }
            Err(error) => {
                return RunOutcome {
                    state: "failed",
                    pane_id: None,
                    workspace_id: None,
                    tab_id: None,
                    worktree_path: None,
                    exit_code: None,
                    summary: None,
                    error: Some(error.message()),
                };
            }
        }
    } else {
        base_cwd
    };

    let prompt = match render_prompt_body(&job.body, payload, job_state_dir, run_number) {
        Ok(text) => text,
        Err(error) => {
            return RunOutcome {
                state: "failed",
                pane_id: None,
                workspace_id: None,
                tab_id: None,
                worktree_path,
                exit_code: None,
                summary: None,
                error: Some(error.message()),
            };
        }
    };

    let placement = placement_for_workspace(job.front_matter.workspace.as_deref());
    let settings = LocalPaneSettings {
        model: job.front_matter.model.clone(),
        mode: job.front_matter.mode.clone(),
        effort: job.front_matter.effort.clone(),
        options: job.front_matter.options.clone(),
    };
    let provider = job
        .front_matter
        .agent
        .clone()
        .unwrap_or_else(|| "claude".into());

    let opened = match agents
        .open_job_pane(
            LocalPaneOpenRequest {
                operation_id: Uuid::now_v7(),
                terminal_pane_id: None,
                provider,
                cwd: exec_cwd,
                resume_session_id: None,
                placement,
                settings,
                notifications: job.front_matter.notifications,
                prompt: Some(prompt),
                images: Vec::new(),
                wait: false,
                timeout_secs: None,
                env: None,
            },
            job.id,
            &job.front_matter.name,
        )
        .await
    {
        Ok(opened) => opened,
        Err(error) => {
            return RunOutcome {
                state: "failed",
                pane_id: None,
                workspace_id: None,
                tab_id: None,
                worktree_path,
                exit_code: None,
                summary: None,
                error: Some(error.message()),
            };
        }
    };

    let before_turns = opened
        .cursor
        .as_deref()
        .and_then(crate::agent::parse_cursor_completed_turns)
        .unwrap_or(0);
    service.bind_run(run_id, opened.pane_id).await;
    if let Err(error) = store::mark_run_dispatched(
        pool,
        run_id,
        opened.pane_id,
        Some(opened.workspace_id),
        Some(opened.tab_id),
        worktree_path.as_deref(),
        before_turns,
    )
    .await
    {
        tracing::error!(%error, %run_id, "failed to record prompt delivery");
    }

    let (state, error) = wait_for_pane_turn_completion(agents, opened.pane_id, before_turns).await;
    RunOutcome {
        state,
        pane_id: Some(opened.pane_id),
        workspace_id: Some(opened.workspace_id),
        tab_id: Some(opened.tab_id),
        worktree_path,
        exit_code: None,
        summary: None,
        error,
    }
}

async fn execute_pane_target(
    service: &JobService,
    job: &LoadedJob,
    run_id: Uuid,
    run_number: i64,
    payload: &TriggerPayload,
    job_state_dir: &Path,
) -> RunOutcome {
    let (pool, agents) = (&service.pool, &service.agents);
    let failed = |error| RunOutcome {
        state: "failed",
        pane_id: None,
        workspace_id: None,
        tab_id: None,
        worktree_path: None,
        exit_code: None,
        summary: None,
        error: Some(error),
    };
    let prompt = match render_prompt_body(&job.body, payload, job_state_dir, run_number) {
        Ok(prompt) => prompt,
        Err(error) => return failed(error.message()),
    };
    let Some(configured) = job.front_matter.pane else {
        return failed(agent_text!("daemon.jobs.run.targetPaneMissing").into());
    };
    let mut changes = service.subscribe_changes();
    let mut events = agents.subscribe();
    let mut waiting = None;
    let (delivery, mut anchor, target_pane, current) = loop {
        let delivery = service.lock_delivery(job.id).await;
        changes.borrow_and_update();
        if let Some(reason) = service.state.lock().await.rejection(job) {
            return failed(reason);
        }
        let mut anchor = match store::load_pane_anchor(pool, job.id, Some(configured)).await {
            Ok(anchor) => anchor,
            Err(error) => return failed(error.message()),
        };
        let pane = anchor.as_ref().map_or(configured, |a| a.pane_id);
        let current = agents.job_pane_info(pane).await;
        if !current.as_ref().is_some_and(|info| {
            matches!(
                info.status,
                LocalPaneStatus::Running
                    | LocalPaneStatus::WaitingApproval
                    | LocalPaneStatus::Recovering
            )
        }) {
            break (delivery, anchor, pane, current);
        }
        if waiting != Some(pane) {
            service.bind_run(run_id, pane).await;
            follow_pane_workspace(agents, pool, job.id, anchor.as_mut(), pane).await;
            if let Err(error) = store::update_run(
                pool,
                run_id,
                "waiting_pane",
                Some(pane),
                None,
                None,
                None,
                None,
                None,
                None,
                None,
            )
            .await
            {
                return failed(error.message());
            }
            waiting = Some(pane);
        }
        drop(delivery);
        // A retarget wakes the waiter even if the old Pane never becomes idle.
        let timeout = tokio::time::sleep(Duration::from_secs(5));
        tokio::pin!(timeout);
        loop {
            tokio::select! {
                _ = &mut timeout => break,
                _ = changes.changed() => break,
                event = events.recv() => match event {
                    Ok(event) if event.pane_id() != pane => continue,
                    _ => break,
                }
            }
        }
    };
    if let Some(current) = current {
        service.bind_run(run_id, target_pane).await;
        let before_turns = current.completed_turns;
        // Its Tab can move while the run waits; the run records where it sends.
        follow_pane_workspace(agents, pool, job.id, anchor.as_mut(), target_pane).await;
        if let Err(error) = store::update_run(
            pool,
            run_id,
            "running",
            Some(target_pane),
            anchor.as_ref().and_then(|a| a.workspace_id),
            None,
            None,
            None,
            None,
            None,
            None,
        )
        .await
        {
            return failed(error.message());
        }
        match agents
            .cli_pane_send(LocalPaneSendRequest {
                operation_id: Uuid::now_v7(),
                pane_id: target_pane,
                text: prompt.clone(),
                images: Vec::new(),
                force: false,
                wait: false,
                timeout_secs: None,
            })
            .await
        {
            Ok(sent) => {
                let before_turns = crate::agent::parse_cursor_completed_turns(&sent.cursor)
                    .unwrap_or(before_turns);
                if let Err(error) = store::mark_run_dispatched(
                    pool,
                    run_id,
                    target_pane,
                    anchor.as_ref().and_then(|a| a.workspace_id),
                    None,
                    None,
                    before_turns,
                )
                .await
                {
                    tracing::error!(%error, %run_id, "failed to record prompt delivery");
                }
                drop(delivery);
                let (state, error) =
                    wait_for_pane_turn_completion(agents, target_pane, before_turns).await;
                return RunOutcome {
                    state,
                    pane_id: Some(target_pane),
                    workspace_id: anchor.as_ref().and_then(|a| a.workspace_id),
                    tab_id: None,
                    worktree_path: None,
                    exit_code: None,
                    summary: None,
                    error,
                };
            }
            // Refusal by a live Pane is not a request to start another session.
            Err(error) => {
                return RunOutcome {
                    pane_id: Some(target_pane),
                    workspace_id: anchor.as_ref().and_then(|a| a.workspace_id),
                    ..failed(error.message())
                };
            }
        }
    }

    // Target pane is closed: resume saved native session in saved workspace,
    // falling back to a fresh Tab in that workspace.
    let Some(anchor) = anchor else {
        return RunOutcome {
            state: "failed",
            pane_id: Some(target_pane),
            workspace_id: None,
            tab_id: None,
            worktree_path: None,
            exit_code: None,
            summary: None,
            error: Some(agent_text!("daemon.jobs.run.targetPaneClosed", pane = target_pane).into()),
        };
    };
    let provider = anchor
        .provider
        .clone()
        .or_else(|| job.front_matter.agent.clone())
        .unwrap_or_else(|| "claude".into());
    let cwd = anchor
        .cwd
        .clone()
        .or_else(|| job.front_matter.cwd.clone())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            directories::BaseDirs::new()
                .map(|b| b.home_dir().to_path_buf())
                .unwrap_or_else(|| PathBuf::from("."))
        });
    let placement = match anchor.workspace_id {
        Some(workspace_id) => LocalPaneOpenPlacement::NewTab {
            workspace_id: Some(workspace_id),
            workspace_name: None,
        },
        None => placement_for_workspace(job.front_matter.workspace.as_deref()),
    };

    let opened = match agents
        .open_job_anchor(
            LocalPaneOpenRequest {
                operation_id: Uuid::now_v7(),
                terminal_pane_id: None,
                provider,
                cwd,
                resume_session_id: anchor.provider_session_id,
                placement,
                settings: LocalPaneSettings::default(),
                notifications: None,
                prompt: Some(prompt),
                images: Vec::new(),
                wait: false,
                timeout_secs: None,
                env: None,
            },
            job.id,
            &job.front_matter.name,
        )
        .await
    {
        Ok(opened) => opened,
        Err(error) => {
            return RunOutcome {
                state: "failed",
                pane_id: Some(target_pane),
                workspace_id: anchor.workspace_id,
                tab_id: None,
                worktree_path: None,
                exit_code: None,
                summary: None,
                error: Some(error.message()),
            };
        }
    };

    let now = unix_now();
    let updated_anchor = LocalJobPaneAnchor {
        pane_id: opened.pane_id,
        workspace_id: Some(opened.workspace_id),
        provider: Some(opened.provider.clone()),
        provider_session_id: (!opened.session_id.is_empty()
            && !opened
                .session_id
                .starts_with(stoa_domain::PENDING_PROVIDER_SESSION_PREFIX))
        .then(|| opened.session_id.clone()),
        cwd: Some(opened.cwd.to_string_lossy().into_owned()),
    };
    if let Err(error) =
        store::save_pane_anchor(pool, job.id, configured, &updated_anchor, now).await
    {
        tracing::error!(%error, %run_id, "failed to save resumed pane anchor");
    }

    let before_turns = opened
        .cursor
        .as_deref()
        .and_then(crate::agent::parse_cursor_completed_turns)
        .unwrap_or(0);
    service.bind_run(run_id, opened.pane_id).await;
    if let Err(error) = store::mark_run_dispatched(
        pool,
        run_id,
        opened.pane_id,
        Some(opened.workspace_id),
        Some(opened.tab_id),
        None,
        before_turns,
    )
    .await
    {
        tracing::error!(%error, %run_id, "failed to record prompt delivery");
    }

    drop(delivery);
    let (state, error) = wait_for_pane_turn_completion(agents, opened.pane_id, before_turns).await;
    RunOutcome {
        state,
        pane_id: Some(opened.pane_id),
        workspace_id: Some(opened.workspace_id),
        tab_id: Some(opened.tab_id),
        worktree_path: None,
        exit_code: None,
        summary: None,
        error,
    }
}

fn command_environment(
    job_id: Uuid,
    name: &str,
    run_number: i64,
    payload: &TriggerPayload,
    job_state_dir: &Path,
) -> DaemonResult<BTreeMap<String, String>> {
    std::fs::create_dir_all(job_state_dir)?;
    let mut env = BTreeMap::new();
    env.insert("STOA_JOB_ID".into(), job_id.to_string());
    env.insert("STOA_JOB_NAME".into(), name.to_owned());
    env.insert("STOA_JOB_RUN".into(), run_number.to_string());
    env.insert("STOA_JOB_TRIGGER".into(), payload.kind.clone());
    env.insert(
        "STOA_JOB_DIR".into(),
        job_state_dir.to_string_lossy().into_owned(),
    );
    if let Some(gate_output) = &payload.gate_output {
        let val = spill_if_large(gate_output, job_state_dir, run_number, "gate")?;
        env.insert("STOA_JOB_GATE_OUTPUT".into(), val);
    }
    if !payload.files.is_empty() {
        env.insert("STOA_JOB_FILES".into(), payload.files.join("\n"));
    }
    if let Some(body_bytes) = &payload.webhook_body {
        let dir = job_state_dir.join("payloads");
        std::fs::create_dir_all(&dir)?;
        let body_path = dir.join(format!("run-{run_number}-webhook.bin"));
        crate::files::atomic_write(&body_path, body_bytes, false)?;
        env.insert(
            "STOA_JOB_WEBHOOK_BODY_FILE".into(),
            body_path.to_string_lossy().into_owned(),
        );
    }
    if let Some(headers) = &payload.webhook_headers {
        env.insert(
            "STOA_JOB_WEBHOOK_HEADERS".into(),
            serde_json::to_string(headers)?,
        );
    }
    Ok(env)
}

async fn execute_command_target(
    pool: &SqlitePool,
    job: &LoadedJob,
    run_id: Uuid,
    run_number: i64,
    payload: &TriggerPayload,
    job_state_dir: &Path,
) -> RunOutcome {
    let base_cwd = PathBuf::from(
        job.front_matter
            .cwd
            .as_deref()
            .expect("validated command directory"),
    );
    let mut worktree_path = None;
    let exec_cwd = if job.front_matter.isolation == IsolationKind::Worktree {
        match create_worktree(
            &base_cwd,
            job.front_matter.base.as_deref(),
            job_state_dir,
            run_number,
        )
        .await
        {
            Ok(path) => {
                worktree_path = Some(path.to_string_lossy().into_owned());
                path
            }
            Err(error) => {
                return RunOutcome {
                    state: "failed",
                    pane_id: None,
                    workspace_id: None,
                    tab_id: None,
                    worktree_path: None,
                    exit_code: None,
                    summary: None,
                    error: Some(error.message()),
                };
            }
        }
    } else {
        base_cwd
    };

    let result = async {
        let env = command_environment(job.id, job.name(), run_number, payload, job_state_dir)?;
        store::update_run(
            pool,
            run_id,
            "running",
            None,
            None,
            None,
            worktree_path.as_deref(),
            None,
            None,
            None,
            None,
        )
        .await?;

        let script = job
            .front_matter
            .command
            .as_deref()
            .expect("validated command");
        run_shell_command(
            script,
            &exec_cwd,
            DEFAULT_COMMAND_TIMEOUT,
            None,
            &env,
            MAX_COMMAND_STDOUT_BYTES,
            MAX_COMMAND_STDERR_BYTES,
        )
        .await
    }
    .await;
    match result {
        Ok(res) if res.timed_out => RunOutcome {
            state: "failed",
            pane_id: None,
            workspace_id: None,
            tab_id: None,
            worktree_path,
            exit_code: None,
            summary: truncate_summary(&res.stdout),
            error: Some(
                agent_text!(
                    "daemon.jobs.run.commandTimedOut",
                    seconds = DEFAULT_COMMAND_TIMEOUT.as_secs()
                )
                .into(),
            ),
        },
        Ok(res) if res.exit_code == Some(0) => RunOutcome {
            state: "completed",
            pane_id: None,
            workspace_id: None,
            tab_id: None,
            worktree_path,
            exit_code: Some(0),
            summary: truncate_summary(&res.stdout),
            error: None,
        },
        Ok(res) => {
            let error: Message = match (truncate_summary(&res.stderr), res.exit_code) {
                (Some(stderr), _) => stderr.into(),
                (None, Some(code)) => {
                    agent_text!("daemon.jobs.run.commandExited", code = code).into()
                }
                (None, None) => agent_text!("daemon.jobs.run.commandSignaled").into(),
            };
            RunOutcome {
                state: "failed",
                pane_id: None,
                workspace_id: None,
                tab_id: None,
                worktree_path,
                exit_code: res.exit_code,
                summary: truncate_summary(&res.stdout),
                error: Some(error),
            }
        }
        Err(error) => RunOutcome {
            state: "failed",
            pane_id: None,
            workspace_id: None,
            tab_id: None,
            worktree_path,
            exit_code: None,
            summary: None,
            error: Some(error.message()),
        },
    }
}

fn placement_for_workspace(workspace: Option<&str>) -> LocalPaneOpenPlacement {
    let Some(raw) = workspace.map(str::trim).filter(|s| !s.is_empty()) else {
        return LocalPaneOpenPlacement::NewWorkspace { name: None };
    };
    if let Ok(workspace_id) = raw.parse::<WorkspaceId>() {
        LocalPaneOpenPlacement::NewTab {
            workspace_id: Some(workspace_id),
            workspace_name: None,
        }
    } else {
        LocalPaneOpenPlacement::NewTab {
            workspace_id: None,
            workspace_name: Some(raw.to_owned()),
        }
    }
}

/// Waits on `AgentManager::subscribe()` until the turn started on `pane_id` completes, fails,
/// is interrupted, or the Pane closes/becomes unavailable. Pending approvals keep waiting until
/// the user answers them (they never auto-deny).
pub(crate) async fn wait_for_pane_turn_completion(
    agents: &Arc<AgentManager>,
    pane_id: PaneId,
    completed_turns_before: u64,
) -> (&'static str, Option<Message>) {
    let outcome = |state: Option<AgentTurnState>| match state {
        Some(AgentTurnState::Failed) => (
            "failed",
            Some(agent_text!("daemon.jobs.run.turnFailed").into()),
        ),
        Some(AgentTurnState::Interrupted) => (
            "failed",
            Some(agent_text!("daemon.jobs.run.turnInterrupted").into()),
        ),
        _ => ("completed", None),
    };
    let mut rx = agents.subscribe();
    let mut saw_running = false;
    loop {
        if let Some(info) = agents.job_pane_info(pane_id).await {
            if info.status == LocalPaneStatus::Running {
                saw_running = true;
            }
            if info.status == LocalPaneStatus::Unavailable {
                return (
                    "failed",
                    Some(agent_text!("daemon.jobs.run.paneUnavailable").into()),
                );
            }
            if info.completed_turns > completed_turns_before
                && !matches!(
                    info.status,
                    LocalPaneStatus::Running
                        | LocalPaneStatus::WaitingApproval
                        | LocalPaneStatus::Recovering
                )
            {
                return outcome(info.last_outcome);
            }
            if saw_running
                && matches!(
                    info.status,
                    LocalPaneStatus::Idle
                        | LocalPaneStatus::BackgroundTasks
                        | LocalPaneStatus::Error
                )
            {
                return outcome(info.last_outcome);
            }
        } else {
            return (
                "failed",
                Some(agent_text!("daemon.jobs.run.paneClosed").into()),
            );
        }

        match tokio::time::timeout(Duration::from_secs(5), rx.recv()).await {
            Ok(Ok(AgentDaemonMessage::TurnState {
                pane_id: event_pane,
                state: AgentTurnState::Running,
                ..
            })) if event_pane == pane_id => {
                saw_running = true;
            }
            Ok(Ok(_)) | Ok(Err(broadcast::error::RecvError::Lagged(_))) | Err(_) => {}
            Ok(Err(broadcast::error::RecvError::Closed)) => {
                return (
                    "failed",
                    Some(agent_text!("daemon.jobs.run.agentEventsEnded").into()),
                );
            }
        }
    }
}

fn truncate_summary(text: &str) -> Option<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut out: String = trimmed.chars().take(SUMMARY_MAX_CHARS).collect();
    if trimmed.chars().count() > SUMMARY_MAX_CHARS {
        out.push('…');
    }
    Some(out)
}

pub fn unix_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

/// Records in a job's anchor the Workspace that holds its live Pane now: a Tab can move to
/// another Workspace, and a closed Pane resumes in the Workspace it was last seen in.
async fn follow_pane_workspace(
    agents: &AgentManager,
    pool: &SqlitePool,
    job_id: Uuid,
    anchor: Option<&mut LocalJobPaneAnchor>,
    pane: PaneId,
) {
    if let Some(saved) = anchor
        && let Ok(Some(workspace_id)) = agents.pane_workspace_id(pane).await
        && saved.workspace_id != Some(workspace_id)
    {
        saved.workspace_id = Some(workspace_id);
        // Only the Workspace: the job may have been pointed at another Pane meanwhile.
        if let Err(error) =
            store::update_anchor_workspace(pool, job_id, pane, workspace_id, unix_now()).await
        {
            tracing::error!(%error, %job_id, "failed to follow pane workspace");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_placeholders_raw_suffix_and_spills_large_payloads_without_stoa_instructions() {
        let dir = std::env::temp_dir().join(format!("stoa-job-render-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();

        let payload = TriggerPayload {
            kind: "gate".into(),
            detail: Some("changed".into()),
            gate_output: Some("PR #42 opened".into()),
            files: vec!["src/main.rs".into()],
            webhook_body: None,
            webhook_headers: None,
            depth: 0,
        };

        // Explicit placeholders (strips trailing newlines from command outputs for inline use)
        let trailing_nl_payload = TriggerPayload {
            kind: "every".into(),
            gate_output: Some("16:17\n".into()),
            ..Default::default()
        };
        let inline = render_prompt_body(
            "현재 시각({{gate.output}}, 분이 소수) 알려줘",
            &trailing_nl_payload,
            &dir,
            1,
        )
        .unwrap();
        assert_eq!(inline, "현재 시각(16:17, 분이 소수) 알려줘");

        let rendered = render_prompt_body(
            "Review:\n{{gate.output}}\nFiles: {{files}}",
            &payload,
            &dir,
            1,
        )
        .unwrap();
        assert_eq!(rendered, "Review:\nPR #42 opened\nFiles: src/main.rs");

        let literal = TriggerPayload {
            gate_output: Some("{{files}} {{trigger}}".into()),
            ..payload.clone()
        };
        assert_eq!(
            render_prompt_body("{{gate.output}} {{files}}", &literal, &dir, 1).unwrap(),
            "{{files}} {{trigger}} src/main.rs"
        );

        // No placeholder -> appends raw data with zero Stoa instructions
        let appended = render_prompt_body("Check these changes.", &payload, &dir, 2).unwrap();
        assert_eq!(
            appended,
            "Check these changes.\n\nPR #42 opened\n\nsrc/main.rs"
        );

        // Large payload (> 32 KiB) spills to file path
        let huge = "x".repeat(INLINE_PAYLOAD_LIMIT + 100);
        let big_payload = TriggerPayload {
            kind: "webhook".into(),
            webhook_body: Some(huge.into_bytes()),
            ..Default::default()
        };
        let spilled = render_prompt_body("Inspect payload:", &big_payload, &dir, 3).unwrap();
        assert!(spilled.contains("run-3-payload.txt"), "{spilled}");
        assert!(dir.join("payloads/run-3-payload.txt").is_file());

        let webhook = TriggerPayload {
            webhook_body: Some(b"body".to_vec()),
            ..Default::default()
        };
        let blocked = dir.join("blocked");
        std::fs::create_dir_all(&blocked).unwrap();
        std::fs::write(blocked.join("payloads"), b"file").unwrap();
        assert!(command_environment(Uuid::now_v7(), "hook", 1, &webhook, &blocked).is_err());
        let _ = std::fs::remove_dir_all(dir);
    }
}
