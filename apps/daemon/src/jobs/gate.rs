//! Shell gate execution and evaluation (`exit0`, `changed`, `output`, `new`) plus shared
//! cross-platform bounded shell execution with process-group timeout kills.
use std::{
    collections::{BTreeMap, HashSet},
    path::Path,
    process::Stdio,
    time::Duration,
};

use sha2::{Digest, Sha256};
use sqlx::SqliteConnection;
use stoa_protocol::agent_text;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use uuid::Uuid;

use crate::{
    error::{DaemonError, DaemonResult, Message},
    jobs::{
        definition::{GateConfig, GateWhen},
        store::{self, GateStateRow},
    },
};

pub const MAX_GATE_STDOUT_BYTES: usize = 1024 * 1024;
pub const MAX_GATE_STDERR_BYTES: usize = 2 * 1024;
const MAX_SEEN_LINES: usize = 10_000;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ShellRunResult {
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub stdout: String,
    pub stderr: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum GateOutcome {
    Passed { output: String },
    Skipped { reason: Message },
}

pub fn shell_command(script: &str) -> tokio::process::Command {
    #[cfg(unix)]
    {
        let mut cmd = crate::process::async_command("sh");
        cmd.args(["-c", script]);
        cmd
    }
    #[cfg(windows)]
    {
        let mut cmd = crate::process::async_command("cmd");
        cmd.args(["/C", script]);
        cmd
    }
}

/// Runs a shell script in `cwd` using the user's login PATH, optional stdin bytes, extra env
/// variables, bounded stdout/stderr capture, and process-group kill on timeout.
pub async fn run_shell_command(
    script: &str,
    cwd: &Path,
    timeout: Duration,
    stdin_bytes: Option<&[u8]>,
    extra_env: &BTreeMap<String, String>,
    max_stdout: usize,
    max_stderr: usize,
) -> DaemonResult<ShellRunResult> {
    let search = crate::login_path::current().await;
    let mut cmd = shell_command(script);
    cmd.current_dir(cwd)
        .env("PATH", &search.path)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if stdin_bytes.is_some() {
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }
    for (key, value) in extra_env {
        cmd.env(key, value);
    }
    #[cfg(unix)]
    cmd.process_group(0);

    let mut child = cmd.spawn().map_err(|error| {
        DaemonError::said(agent_text!(
            "daemon.jobs.run.shellStartFailed",
            error = error
        ))
    })?;
    let pid = child.id();

    let stdin = child.stdin.take();
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    let mut stdout_bytes = Vec::new();
    let mut stderr_bytes = Vec::new();
    // Descendants may hold any pipe open after the shell exits. Drain under the same
    // deadline and keep the process group leader unreaped until the pipes close.
    let completed = tokio::time::timeout(timeout, async {
        tokio::join!(
            async {
                if let (Some(bytes), Some(mut stdin)) = (stdin_bytes, stdin) {
                    let _ = stdin.write_all(bytes).await;
                    let _ = stdin.shutdown().await;
                }
            },
            read_bounded(stdout, max_stdout, &mut stdout_bytes),
            read_bounded(stderr, max_stderr, &mut stderr_bytes),
        );
        child.wait().await
    })
    .await;
    let (exit_code, timed_out) = match completed {
        Ok(status) => (status?.code(), false),
        Err(_) => {
            kill_process_tree(&mut child, pid).await;
            let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
            (None, true)
        }
    };

    Ok(ShellRunResult {
        exit_code,
        timed_out,
        stdout: String::from_utf8_lossy(&stdout_bytes).into_owned(),
        stderr: String::from_utf8_lossy(&stderr_bytes).into_owned(),
    })
}

async fn read_bounded<R: AsyncRead + Unpin>(mut reader: R, limit: usize, out: &mut Vec<u8>) {
    let mut buf = [0u8; 8192];
    loop {
        match reader.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if out.len() < limit {
                    let take = (limit - out.len()).min(n);
                    out.extend_from_slice(&buf[..take]);
                }
            }
        }
    }
}

async fn kill_process_tree(child: &mut tokio::process::Child, pid: Option<u32>) {
    #[cfg(unix)]
    if let Some(pid) = pid {
        unsafe {
            libc::kill(-(pid as i32), libc::SIGKILL);
        }
    }
    #[cfg(windows)]
    if let Some(pid) = pid {
        let _ = crate::process::async_command("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
    }
    let _ = child.start_kill();
}

pub(super) async fn run_gate(
    gate: &GateConfig,
    default_cwd: &Path,
) -> DaemonResult<ShellRunResult> {
    let cwd = gate.cwd.as_deref().map(Path::new).unwrap_or(default_cwd);
    let timeout = gate.timeout_duration()?;
    run_shell_command(
        &gate.command,
        cwd,
        timeout,
        None,
        &BTreeMap::new(),
        MAX_GATE_STDOUT_BYTES,
        MAX_GATE_STDERR_BYTES,
    )
    .await
}

/// Advance changed/new only in the transaction that records the run.
pub(super) async fn record_gate(
    pool: &mut SqliteConnection,
    job_id: Uuid,
    gate: &GateConfig,
    result: ShellRunResult,
    now_unix: i64,
) -> DaemonResult<GateOutcome> {
    let timeout = gate.timeout_duration()?;
    let mut state = store::load_gate_state(&mut *pool, job_id)
        .await?
        .unwrap_or(GateStateRow {
            job_id,
            last_hash: None,
            last_checked_at: None,
            last_outcome: None,
            seen_lines: Vec::new(),
        });
    state.last_checked_at = Some(now_unix);

    if result.timed_out {
        state.last_outcome = Some("timeout".into());
        store::save_gate_state(pool, &state).await?;
        return Ok(GateOutcome::Skipped {
            reason: agent_text!("daemon.jobs.skip.gateTimedOut", seconds = timeout.as_secs())
                .into(),
        });
    }
    if result.exit_code != Some(0) {
        let code = result
            .exit_code
            .map(|c| c.to_string())
            .unwrap_or_else(|| "signal".into());
        let detail = result.stderr.trim();
        let reason: Message = match (result.exit_code, detail.is_empty()) {
            (Some(code), true) => agent_text!("daemon.jobs.skip.gateExited", code = code),
            (Some(code), false) => agent_text!(
                "daemon.jobs.skip.gateExitedWith",
                code = code,
                detail = detail
            ),
            (None, true) => agent_text!("daemon.jobs.skip.gateSignaled"),
            (None, false) => agent_text!("daemon.jobs.skip.gateSignaledWith", detail = detail),
        }
        .into();
        state.last_outcome = Some(format!("exit:{code}"));
        store::save_gate_state(pool, &state).await?;
        return Ok(GateOutcome::Skipped { reason });
    }

    let outcome = match gate.when {
        GateWhen::Exit0 => {
            state.last_hash = Some(sha256_hex(result.stdout.as_bytes()));
            state.last_outcome = Some("passed".into());
            GateOutcome::Passed {
                output: result.stdout,
            }
        }
        GateWhen::Output => {
            state.last_hash = Some(sha256_hex(result.stdout.as_bytes()));
            if result.stdout.trim().is_empty() {
                state.last_outcome = Some("empty".into());
                GateOutcome::Skipped {
                    reason: agent_text!("daemon.jobs.skip.gateNoOutput").into(),
                }
            } else {
                state.last_outcome = Some("passed".into());
                GateOutcome::Passed {
                    output: result.stdout,
                }
            }
        }
        GateWhen::Changed => {
            let hash = sha256_hex(result.stdout.as_bytes());
            let changed = match state.last_hash.as_deref() {
                Some(prev) => prev != hash,
                None => !result.stdout.trim().is_empty(),
            };
            state.last_hash = Some(hash);
            if changed {
                state.last_outcome = Some("passed".into());
                GateOutcome::Passed {
                    output: result.stdout,
                }
            } else {
                state.last_outcome = Some("unchanged".into());
                GateOutcome::Skipped {
                    reason: agent_text!("daemon.jobs.skip.gateUnchanged").into(),
                }
            }
        }
        GateWhen::New => {
            let mut seen: HashSet<String> = state.seen_lines.iter().cloned().collect();
            let mut fresh_lines = Vec::new();
            for line in result.stdout.lines() {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let digest = line_hash_8bytes_hex(trimmed.as_bytes());
                if seen.insert(digest.clone()) {
                    state.seen_lines.push(digest);
                    fresh_lines.push(line);
                }
            }
            if state.seen_lines.len() > MAX_SEEN_LINES {
                let drop_count = state.seen_lines.len() - MAX_SEEN_LINES;
                state.seen_lines.drain(..drop_count);
            }
            state.last_hash = Some(sha256_hex(result.stdout.as_bytes()));
            if fresh_lines.is_empty() {
                state.last_outcome = Some("no_new_lines".into());
                GateOutcome::Skipped {
                    reason: agent_text!("daemon.jobs.skip.gateNoNewLines").into(),
                }
            } else {
                state.last_outcome = Some("passed".into());
                GateOutcome::Passed {
                    output: fresh_lines.join("\n"),
                }
            }
        }
    };

    store::save_gate_state(pool, &state).await?;
    Ok(outcome)
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    bytes_to_hex(&digest)
}

fn line_hash_8bytes_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    bytes_to_hex(&digest[..8])
}

pub fn bytes_to_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn evaluate_gate(
        pool: &sqlx::SqlitePool,
        job_id: Uuid,
        gate: &GateConfig,
        cwd: &Path,
        now: i64,
    ) -> DaemonResult<GateOutcome> {
        let result = run_gate(gate, cwd).await?;
        let mut conn = pool.acquire().await?;
        record_gate(&mut conn, job_id, gate, result, now).await
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shell_deadline_includes_pipes_inherited_by_background_children() {
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            run_shell_command(
                "printf ready; sleep 10 & exit 0",
                &std::env::temp_dir(),
                Duration::from_secs(1),
                None,
                &BTreeMap::new(),
                16,
                16,
            ),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(result.timed_out);
        assert_eq!(result.stdout, "ready");
    }

    #[tokio::test]
    async fn gate_when_modes_behave_as_specified() {
        let pool = crate::db::test_pool().await;
        let cwd = std::env::temp_dir();

        // changed
        let job_changed = Uuid::now_v7();
        let gate = GateConfig {
            command: "printf 'v1\n'".into(),
            when: GateWhen::Changed,
            cwd: None,
            timeout: Some("10s".into()),
        };
        let first = evaluate_gate(&pool, job_changed, &gate, &cwd, 100)
            .await
            .unwrap();
        assert_eq!(
            first,
            GateOutcome::Passed {
                output: "v1\n".into()
            }
        );
        let second = evaluate_gate(&pool, job_changed, &gate, &cwd, 200)
            .await
            .unwrap();
        // Why the gate skipped is the Host's sentence, which each device reads in its language.
        assert_eq!(
            second,
            GateOutcome::Skipped {
                reason: stoa_protocol::agent_text!("daemon.jobs.skip.gateUnchanged").into()
            }
        );
        let gate2 = GateConfig {
            command: "printf 'v2\n'".into(),
            ..gate
        };
        let third = evaluate_gate(&pool, job_changed, &gate2, &cwd, 300)
            .await
            .unwrap();
        assert_eq!(
            third,
            GateOutcome::Passed {
                output: "v2\n".into()
            }
        );

        // new
        let job_new = Uuid::now_v7();
        let gate_new = GateConfig {
            command: "printf 'item-1\nitem-2\n'".into(),
            when: GateWhen::New,
            cwd: None,
            timeout: Some("10s".into()),
        };
        let first_new = evaluate_gate(&pool, job_new, &gate_new, &cwd, 100)
            .await
            .unwrap();
        assert_eq!(
            first_new,
            GateOutcome::Passed {
                output: "item-1\nitem-2".into()
            }
        );
        let second_new = evaluate_gate(
            &pool,
            job_new,
            &GateConfig {
                command: "printf 'item-2\nitem-3\n'".into(),
                ..gate_new.clone()
            },
            &cwd,
            200,
        )
        .await
        .unwrap();
        assert_eq!(
            second_new,
            GateOutcome::Passed {
                output: "item-3".into()
            }
        );
        let third_new = evaluate_gate(
            &pool,
            job_new,
            &GateConfig {
                command: "printf 'item-1\nitem-3\n'".into(),
                ..gate_new
            },
            &cwd,
            300,
        )
        .await
        .unwrap();
        assert!(matches!(third_new, GateOutcome::Skipped { .. }));

        // exit0 failure skips
        let job_fail = Uuid::now_v7();
        let fail_res = evaluate_gate(
            &pool,
            job_fail,
            &GateConfig {
                command: "exit 1".into(),
                when: GateWhen::Exit0,
                cwd: None,
                timeout: Some("10s".into()),
            },
            &cwd,
            100,
        )
        .await
        .unwrap();
        assert!(matches!(fail_res, GateOutcome::Skipped { .. }));
    }
}
