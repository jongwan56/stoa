//! Daemon maintenance a Server starts: the stable binary runs `stoa daemon upgrade` or
//! `restart` as a helper process that outlives this Daemon.
use std::{process::Stdio, sync::Arc, time::Duration};

use stoa_protocol::{DaemonMaintenanceAction, DaemonMaintenanceState, LocalizedText, localized};
use tokio::sync::mpsc;

use crate::{
    config::Paths,
    error::{DaemonError, DaemonResult},
    jobs::JobService,
};

const UPGRADE_SHELL_DRAIN_TIMEOUT: Duration = Duration::from_secs(60);

/// The maintenance one control connection runs; one operation at a time.
pub(super) struct Maintenance {
    active: Option<uuid::Uuid>,
    results: mpsc::Sender<MaintenanceResult>,
}

/// How a `StartMaintenance` request is answered.
pub(super) enum MaintenanceAnswer {
    /// Another operation runs; this refusal is the whole answer.
    Refused(Progress),
    /// The progress to report before [`Maintenance::run`] starts the operation.
    Accepted(Progress, Operation),
}

/// A report before encoding it for Server control. The helper output stays on the Host
/// until the connection seals it with its current Host key.
#[derive(serde::Serialize, serde::Deserialize)]
pub(super) struct Progress {
    pub(super) operation_id: uuid::Uuid,
    pub(super) action: DaemonMaintenanceAction,
    pub(super) state: DaemonMaintenanceState,
    pub(super) phase: stoa_protocol::MaintenancePhase,
    pub(super) error_code: Option<stoa_protocol::MaintenanceErrorCode>,
    /// Every device reads it in its own language.
    pub(super) detail: Option<LocalizedText>,
}

/// An accepted operation that has not started.
pub(super) struct Operation {
    operation_id: uuid::Uuid,
    action: DaemonMaintenanceAction,
    target_version: Option<String>,
}

pub(super) struct MaintenanceResult {
    operation_id: uuid::Uuid,
    action: DaemonMaintenanceAction,
    result: Result<HelperOutcome, LocalizedText>,
}

/// How a helper that exited cleanly left its operation.
#[derive(Debug, PartialEq)]
enum HelperOutcome {
    /// The helper finished the operation.
    Done,
    /// The helper handed the replacement to a process that outlives this Daemon, as a Windows
    /// upgrade does (`deferred`). The replacement Daemon becoming ready ends the operation on the
    /// Server; reporting it finished now would let the Server start the same upgrade again.
    HandedOff,
}

impl Maintenance {
    /// Finished operations arrive on the receiver.
    pub(super) fn new() -> (Self, mpsc::Receiver<MaintenanceResult>) {
        let (results, receiver) = mpsc::channel(1);
        (
            Self {
                active: None,
                results,
            },
            receiver,
        )
    }

    pub(super) fn answer(
        &self,
        operation_id: uuid::Uuid,
        action: DaemonMaintenanceAction,
        target_version: Option<String>,
    ) -> MaintenanceAnswer {
        if self.active.is_some() {
            return MaintenanceAnswer::Refused(Progress {
                operation_id,
                action,
                state: DaemonMaintenanceState::Failed,
                phase: stoa_protocol::MaintenancePhase::Busy,
                error_code: Some(stoa_protocol::MaintenanceErrorCode::MaintenanceBusy),
                detail: Some(localized!("daemon.maintenance.busy")),
            });
        }
        let phase = match action {
            DaemonMaintenanceAction::Upgrade => stoa_protocol::MaintenancePhase::Building,
            DaemonMaintenanceAction::RestartDaemon
            | DaemonMaintenanceAction::RestartAllHosts
            | DaemonMaintenanceAction::RestartAgentHosts
            | DaemonMaintenanceAction::RestartTerminalHost => {
                stoa_protocol::MaintenancePhase::Restarting
            }
        };
        let progress = Progress {
            operation_id,
            action,
            state: DaemonMaintenanceState::Running,
            phase,
            error_code: None,
            detail: Some(match action {
                DaemonMaintenanceAction::Upgrade => {
                    localized!("daemon.maintenance.running.upgrade")
                }
                DaemonMaintenanceAction::RestartDaemon => {
                    localized!("daemon.maintenance.running.restartDaemon")
                }
                DaemonMaintenanceAction::RestartAllHosts => {
                    localized!("daemon.maintenance.running.restartAllHosts")
                }
                DaemonMaintenanceAction::RestartAgentHosts => {
                    localized!("daemon.maintenance.running.restartAgentHosts")
                }
                DaemonMaintenanceAction::RestartTerminalHost => {
                    localized!("daemon.maintenance.running.restartTerminalHost")
                }
            }),
        };
        MaintenanceAnswer::Accepted(
            progress,
            Operation {
                operation_id,
                action,
                target_version,
            },
        )
    }

    /// Starts the helper; its result arrives on the receiver from [`Maintenance::new`].
    pub(super) fn run(&mut self, paths: &Paths, jobs: Arc<JobService>, operation: Operation) {
        let Operation {
            operation_id,
            action,
            target_version,
        } = operation;
        self.active = Some(operation_id);
        let paths = paths.clone();
        let results = self.results.clone();
        tokio::spawn(async move {
            let result = run_maintenance(&paths, &jobs, action, target_version.as_deref()).await;
            let _ = results
                .send(MaintenanceResult {
                    operation_id,
                    action,
                    result,
                })
                .await;
        });
    }

    /// The progress that reports a finished operation.
    pub(super) fn finished(&mut self, result: MaintenanceResult) -> Progress {
        if self.active == Some(result.operation_id) {
            self.active = None;
        }
        let (state, phase, error_code, detail) = match result.result {
            Ok(HelperOutcome::Done) => (
                DaemonMaintenanceState::Succeeded,
                stoa_protocol::MaintenancePhase::Complete,
                None,
                Some(localized!("daemon.maintenance.complete")),
            ),
            Ok(HelperOutcome::HandedOff) => (
                DaemonMaintenanceState::Running,
                stoa_protocol::MaintenancePhase::Applying,
                None,
                Some(localized!("daemon.maintenance.applying")),
            ),
            Err(error) => (
                DaemonMaintenanceState::Failed,
                stoa_protocol::MaintenancePhase::Failed,
                Some(stoa_protocol::MaintenanceErrorCode::MaintenanceFailed),
                Some(error),
            ),
        };
        Progress {
            operation_id: result.operation_id,
            action: result.action,
            state,
            phase,
            error_code,
            detail,
        }
    }
}

async fn run_maintenance(
    paths: &Paths,
    jobs: &Arc<JobService>,
    action: DaemonMaintenanceAction,
    target_version: Option<&str>,
) -> Result<HelperOutcome, LocalizedText> {
    let _upgrade_drain = if action == DaemonMaintenanceAction::Upgrade {
        Some(
            jobs.begin_upgrade_drain(UPGRADE_SHELL_DRAIN_TIMEOUT)
                .await?,
        )
    } else {
        None
    };
    let mut command = crate::process::async_command(paths.daemon_program());
    isolate_maintenance_process(&mut command);
    command
        .arg("daemon")
        .env("PATH", maintenance_path(paths))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(false);
    match action {
        DaemonMaintenanceAction::Upgrade => {
            let target = target_version.ok_or_else(|| {
                unexpected(DaemonError::configuration(
                    "upgrade request omitted the target version",
                ))
            })?;
            semver::Version::parse(target).map_err(|_| {
                unexpected(DaemonError::configuration(
                    "upgrade request had an invalid target version",
                ))
            })?;
            command.args(["upgrade", "--version", target, "--json"]);
        }
        DaemonMaintenanceAction::RestartDaemon => {
            command.arg("restart");
        }
        DaemonMaintenanceAction::RestartAllHosts => {
            command.args(["restart", "--all-hosts"]);
        }
        DaemonMaintenanceAction::RestartAgentHosts => {
            command.args(["restart", "--agent-hosts"]);
        }
        DaemonMaintenanceAction::RestartTerminalHost => {
            command.args(["restart", "--terminal-host"]);
        }
    }
    let mut child = command
        .spawn()
        .map_err(|error| start_failed(action, &error))?;
    let stderr = child.stderr.take().ok_or_else(|| {
        unexpected(DaemonError::installation(
            "maintenance helper stderr was unavailable",
        ))
    })?;
    let stdout = child.stdout.take().ok_or_else(|| {
        unexpected(DaemonError::installation(
            "maintenance helper stdout was unavailable",
        ))
    })?;
    let detail = tokio::spawn(read_tail(stderr, 2048));
    let output = tokio::spawn(read_tail(stdout, 4096));
    let status = child
        .wait()
        .await
        .map_err(|error| unexpected(error.into()))?;
    let detail = detail
        .await
        .map_err(|error| {
            unexpected(DaemonError::installation(format!(
                "maintenance log task: {error}"
            )))
        })?
        .map_err(unexpected)?;
    let output = output
        .await
        .map_err(|error| {
            unexpected(DaemonError::installation(format!(
                "maintenance output task: {error}"
            )))
        })?
        .map_err(unexpected)?;
    if !status.success() {
        let detail = if detail.is_empty() {
            String::new()
        } else {
            format!(": {detail}")
        };
        return Err(failed(action, status.code(), &detail));
    }
    Ok(helper_outcome(&output))
}

/// A failure no sentence of ours describes, in the words of the error itself.
fn unexpected(error: DaemonError) -> LocalizedText {
    LocalizedText::verbatim(truncate_detail(&error.user_message(), 2048))
}

/// Why the operation's helper did not start: which operation, then the system's own text.
fn start_failed(action: DaemonMaintenanceAction, error: &std::io::Error) -> LocalizedText {
    match action {
        DaemonMaintenanceAction::Upgrade => {
            localized!("daemon.maintenance.startFailed.upgrade", error = error)
        }
        DaemonMaintenanceAction::RestartDaemon => {
            localized!(
                "daemon.maintenance.startFailed.restartDaemon",
                error = error
            )
        }
        DaemonMaintenanceAction::RestartAllHosts => {
            localized!(
                "daemon.maintenance.startFailed.restartAllHosts",
                error = error
            )
        }
        DaemonMaintenanceAction::RestartAgentHosts => {
            localized!(
                "daemon.maintenance.startFailed.restartAgentHosts",
                error = error
            )
        }
        DaemonMaintenanceAction::RestartTerminalHost => {
            localized!(
                "daemon.maintenance.startFailed.restartTerminalHost",
                error = error
            )
        }
    }
}

/// Host settings show a failure after "Failed": which operation, how its helper exited, then
/// the helper's own words (`detail`, empty or starting with ": ").
fn failed(action: DaemonMaintenanceAction, code: Option<i32>, detail: &str) -> LocalizedText {
    use DaemonMaintenanceAction::{
        RestartAgentHosts, RestartAllHosts, RestartDaemon, RestartTerminalHost, Upgrade,
    };
    match (action, code) {
        (Upgrade, Some(code)) => localized!(
            "daemon.maintenance.failed.upgrade.exitCode",
            code = code,
            detail = detail
        ),
        (Upgrade, None) => {
            localized!(
                "daemon.maintenance.failed.upgrade.noExitCode",
                detail = detail
            )
        }
        (RestartDaemon, Some(code)) => localized!(
            "daemon.maintenance.failed.restartDaemon.exitCode",
            code = code,
            detail = detail
        ),
        (RestartDaemon, None) => localized!(
            "daemon.maintenance.failed.restartDaemon.noExitCode",
            detail = detail
        ),
        (RestartAllHosts, Some(code)) => localized!(
            "daemon.maintenance.failed.restartAllHosts.exitCode",
            code = code,
            detail = detail
        ),
        (RestartAllHosts, None) => localized!(
            "daemon.maintenance.failed.restartAllHosts.noExitCode",
            detail = detail
        ),
        (RestartAgentHosts, Some(code)) => localized!(
            "daemon.maintenance.failed.restartAgentHosts.exitCode",
            code = code,
            detail = detail
        ),
        (RestartAgentHosts, None) => localized!(
            "daemon.maintenance.failed.restartAgentHosts.noExitCode",
            detail = detail
        ),
        (RestartTerminalHost, Some(code)) => localized!(
            "daemon.maintenance.failed.restartTerminalHost.exitCode",
            code = code,
            detail = detail
        ),
        (RestartTerminalHost, None) => localized!(
            "daemon.maintenance.failed.restartTerminalHost.noExitCode",
            detail = detail
        ),
    }
}

/// Reads the outcome from the last line `stoa daemon upgrade --json` prints; other helpers
/// print nothing and are done when they exit.
fn helper_outcome(output: &str) -> HelperOutcome {
    let status = output
        .lines()
        .rev()
        .find(|line| !line.trim().is_empty())
        .and_then(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .and_then(|output| output["status"].as_str().map(str::to_owned));
    if status.as_deref() == Some("deferred") {
        HelperOutcome::HandedOff
    } else {
        HelperOutcome::Done
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn isolate_maintenance_process(command: &mut tokio::process::Command) {
    // launchd kills the remaining members of a job's process group when the
    // job is booted out. The maintenance helper must survive that transition
    // long enough to bootstrap the replacement Daemon.
    command.process_group(0);
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn isolate_maintenance_process(_command: &mut tokio::process::Command) {}

fn maintenance_path(paths: &Paths) -> std::ffi::OsString {
    let mut directories = crate::env::path()
        .as_deref()
        .map(std::env::split_paths)
        .into_iter()
        .flatten()
        .collect::<Vec<_>>();
    if let Some(parent) = paths.binary.parent() {
        directories.push(parent.to_path_buf());
    }
    if let Some(base) = directories::BaseDirs::new() {
        directories.push(base.home_dir().join(".cargo/bin"));
    }
    if cfg!(target_os = "macos") {
        directories.extend(["/opt/homebrew/bin".into(), "/usr/local/bin".into()]);
    }
    let mut seen = std::collections::HashSet::new();
    directories.retain(|directory| seen.insert(directory.clone()));
    std::env::join_paths(directories).unwrap_or_default()
}

async fn read_tail(
    mut reader: impl tokio::io::AsyncRead + Unpin,
    limit: usize,
) -> DaemonResult<String> {
    use tokio::io::AsyncReadExt;
    let mut tail = Vec::new();
    let mut buffer = [0_u8; 8192];
    loop {
        let read = reader.read(&mut buffer).await?;
        if read == 0 {
            break;
        }
        tail.extend_from_slice(&buffer[..read]);
        if tail.len() > limit {
            tail.drain(..tail.len() - limit);
        }
    }
    while !tail.is_empty() && std::str::from_utf8(&tail).is_err() {
        tail.remove(0);
    }
    Ok(String::from_utf8(tail)
        .unwrap_or_default()
        .trim()
        .to_owned())
}

fn truncate_detail(value: &str, max_bytes: usize) -> String {
    if value.len() <= max_bytes {
        return value.to_owned();
    }
    let mut end = max_bytes;
    while end > 0 && !value.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &value[..end])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_upgrade_a_windows_helper_finishes_later_still_runs() {
        let deferred = r#"{"status":"deferred","currentVersion":"0.2.179","targetVersion":"0.2.180","target":"x86_64-pc-windows-msvc","daemon":true,"detail":"Windows update helper will finish after this process exits"}"#;
        assert_eq!(
            helper_outcome(&format!("{deferred}\n")),
            HelperOutcome::HandedOff
        );
        assert_eq!(
            helper_outcome(r#"{"status":"upgraded","currentVersion":"0.2.179"}"#),
            HelperOutcome::Done
        );
        assert_eq!(helper_outcome(""), HelperOutcome::Done);

        let (mut maintenance, _) = Maintenance::new();
        let operation_id = uuid::Uuid::now_v7();
        maintenance.active = Some(operation_id);
        let progress = maintenance.finished(MaintenanceResult {
            operation_id,
            action: DaemonMaintenanceAction::Upgrade,
            result: Ok(HelperOutcome::HandedOff),
        });
        assert!(matches!(
            progress,
            Progress {
                state: DaemonMaintenanceState::Running,
                phase: stoa_protocol::MaintenancePhase::Applying,
                ..
            }
        ));
        // The handed-off operation no longer blocks this Daemon; the Server keeps it running.
        assert!(maintenance.active.is_none());
        let progress = maintenance.finished(MaintenanceResult {
            operation_id,
            action: DaemonMaintenanceAction::Upgrade,
            result: Ok(HelperOutcome::Done),
        });
        assert!(matches!(
            progress,
            Progress {
                state: DaemonMaintenanceState::Succeeded,
                ..
            }
        ));
    }

    #[test]
    fn maintenance_details_are_utf8_safe_and_bounded() {
        let value = "실패".repeat(1000);
        let detail = truncate_detail(&value, 101);
        assert!(detail.is_char_boundary(detail.len()));
        assert!(detail.len() <= 104);
        assert!(detail.ends_with('…'));
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn macos_maintenance_helper_leads_its_own_process_group() {
        let mut command = tokio::process::Command::new("/bin/sh");
        command.args(["-c", "printf '%s ' \"$$\"; ps -o pgid= -p \"$$\""]);
        isolate_maintenance_process(&mut command);

        let output = command.output().await.unwrap();
        assert!(output.status.success());
        let identifiers = String::from_utf8(output.stdout)
            .unwrap()
            .split_whitespace()
            .map(str::parse::<u32>)
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(identifiers.len(), 2);
        assert_eq!(identifiers[0], identifiers[1]);
    }
}
