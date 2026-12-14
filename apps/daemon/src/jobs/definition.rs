//! Markdown + YAML front matter job definitions stored in `<config>/jobs/<slug>.md`.
//!
//! Secrets (such as webhook secrets) are never written to job files; they stay in SQLite.
use std::{
    collections::{BTreeMap, HashSet},
    path::{Path, PathBuf},
    time::Duration,
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use stoa_domain::PaneId;
use stoa_protocol::{AgentNotificationMode, agent_text};
use uuid::Uuid;

use crate::error::{DaemonError, DaemonResult, Message};

pub const MAX_DEFINITION_BYTES: usize = 128 * 1024;
pub const MAX_BODY_BYTES: usize = 32 * 1024;
pub const MAX_NAME_CHARS: usize = 120;
pub const MAX_RUNS_CAP: u32 = 500;
pub const DEFAULT_GATE_TIMEOUT_SECS: u64 = 60;
pub const MAX_GATE_TIMEOUT_SECS: u64 = 3600;
pub const DEFAULT_FILE_DEBOUNCE_MS: u64 = 5_000;
pub const MIN_FILE_DEBOUNCE_MS: u64 = 500;
pub const MAX_FILE_DEBOUNCE_MS: u64 = 300_000;
pub const MIN_EVERY_SECS: u64 = 60;
pub const MAX_EVERY_SECS: u64 = 31 * 86_400;

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CatchUpPolicy {
    #[default]
    Auto,
    Skip,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleTrigger {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cron: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub every: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timezone: Option<String>,
    #[serde(default)]
    pub catch_up: CatchUpPolicy,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnceTrigger {
    pub at: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FileEventKind {
    Create,
    Modify,
    Delete,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileTrigger {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub glob: Option<String>,
    #[serde(default = "default_file_events")]
    pub events: Vec<FileEventKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub debounce: Option<String>,
}

fn default_file_events() -> Vec<FileEventKind> {
    vec![FileEventKind::Create, FileEventKind::Modify]
}

impl FileTrigger {
    pub fn debounce_duration(&self) -> DaemonResult<Duration> {
        match self.debounce.as_deref() {
            Some(raw) => {
                let ms = parse_duration_ms(raw)?;
                if !(MIN_FILE_DEBOUNCE_MS..=MAX_FILE_DEBOUNCE_MS).contains(&ms) {
                    return Err(DaemonError::said(agent_text!(
                        "daemon.jobs.definition.fileDebounceRange",
                        value = raw
                    )));
                }
                Ok(Duration::from_millis(ms))
            }
            None => Ok(Duration::from_millis(DEFAULT_FILE_DEBOUNCE_MS)),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PaneTriggerEvent {
    #[default]
    Finished,
    Failed,
    Approval,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaneTrigger {
    pub pane: PaneId,
    #[serde(default)]
    pub on: PaneTriggerEvent,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum JobChainEvent {
    #[default]
    Completed,
    Failed,
    Any,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobChainTrigger {
    pub job: String,
    #[serde(default)]
    pub on: JobChainEvent,
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookTrigger {
    #[serde(default)]
    pub url_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verify: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GateWhen {
    #[default]
    Exit0,
    Changed,
    Output,
    New,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GateConfig {
    pub command: String,
    #[serde(default)]
    pub when: GateWhen,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout: Option<String>,
}

impl GateConfig {
    pub fn timeout_duration(&self) -> DaemonResult<Duration> {
        match self.timeout.as_deref() {
            Some(raw) => {
                let ms = parse_duration_ms(raw)?;
                let secs = ms / 1000;
                if !(1..=MAX_GATE_TIMEOUT_SECS).contains(&secs) {
                    return Err(DaemonError::said(agent_text!(
                        "daemon.jobs.definition.gateTimeoutRange",
                        max = MAX_GATE_TIMEOUT_SECS,
                        value = raw
                    )));
                }
                Ok(Duration::from_millis(ms))
            }
            None => Ok(Duration::from_secs(DEFAULT_GATE_TIMEOUT_SECS)),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum JobTargetKind {
    #[default]
    Open,
    Pane,
    Command,
}

impl JobTargetKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Pane => "pane",
            Self::Command => "command",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum IsolationKind {
    #[default]
    None,
    Worktree,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OverlapPolicy {
    #[default]
    Skip,
    Queue,
    Parallel,
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobFrontMatter {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<Uuid>,
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,

    // Triggers
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedule: Option<ScheduleTrigger>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub once: Option<OnceTrigger>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<FileTrigger>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane_trigger: Option<PaneTrigger>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job_trigger: Option<JobChainTrigger>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webhook: Option<WebhookTrigger>,

    // Optional pre-check shell gate
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gate: Option<GateConfig>,

    // Target configuration
    #[serde(default)]
    pub target: JobTargetKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub options: BTreeMap<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notifications: Option<AgentNotificationMode>,
    #[serde(default)]
    pub isolation: IsolationKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<String>,

    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane: Option<PaneId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,

    // Run controls
    #[serde(default)]
    pub overlap: OverlapPolicy,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub daily_limit: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_runs: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct LoadedJob {
    pub id: Uuid,
    pub path: PathBuf,
    pub(super) source: std::sync::Arc<str>,
    pub front_matter: JobFrontMatter,
    pub body: String,
}

// Serialize local replacements and deletes. Check editors outside the Daemon again
// after syncing the temporary file, immediately before replacing the definition.
static DEFINITION_WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn check_source(path: &Path, source: &str) -> std::io::Result<()> {
    if std::fs::read(path)? != source.as_bytes() {
        return Err(std::io::Error::other("job definition changed on disk"));
    }
    Ok(())
}

fn replace_definition(path: &Path, source: &str, rendered: &str) -> DaemonResult<()> {
    let _guard = DEFINITION_WRITE.lock().unwrap();
    crate::files::write_checked(path, rendered.as_bytes(), false, || {
        check_source(path, source)
    })
}

impl LoadedJob {
    pub(super) fn replace(&self, rendered: &str) -> DaemonResult<()> {
        replace_definition(&self.path, &self.source, rendered)
    }

    pub(super) fn remove(&self) -> DaemonResult<()> {
        let _guard = DEFINITION_WRITE.lock().unwrap();
        check_source(&self.path, &self.source)?;
        std::fs::remove_file(&self.path)?;
        Ok(())
    }

    pub fn name(&self) -> &str {
        self.front_matter.name.trim()
    }

    pub fn enabled(&self) -> bool {
        self.front_matter.enabled
    }

    pub fn trigger_summaries(&self) -> Vec<String> {
        let mut out = Vec::new();
        if let Some(sched) = &self.front_matter.schedule {
            if let Some(cron) = &sched.cron {
                match &sched.timezone {
                    Some(tz) => out.push(format!("cron: {cron} ({tz})")),
                    None => out.push(format!("cron: {cron}")),
                }
            } else if let Some(every) = &sched.every {
                out.push(format!("every: {every}"));
            }
        }
        if let Some(once) = &self.front_matter.once {
            out.push(format!("once: {}", once.at));
        }
        if let Some(file) = &self.front_matter.file {
            match &file.glob {
                Some(pattern) => out.push(format!("file: {} ({pattern})", file.path)),
                None => out.push(format!("file: {}", file.path)),
            }
        }
        if let Some(pt) = &self.front_matter.pane_trigger {
            let on = match pt.on {
                PaneTriggerEvent::Finished => "finished",
                PaneTriggerEvent::Failed => "failed",
                PaneTriggerEvent::Approval => "approval",
            };
            out.push(format!("pane: {} ({on})", pt.pane));
        }
        if let Some(jt) = &self.front_matter.job_trigger {
            let on = match jt.on {
                JobChainEvent::Completed => "completed",
                JobChainEvent::Failed => "failed",
                JobChainEvent::Any => "any",
            };
            out.push(format!("job: {} ({on})", jt.job));
        }
        if let Some(hook) = &self.front_matter.webhook {
            let auth = if hook.verify.is_some() {
                "verify"
            } else if hook.url_only {
                "urlOnly"
            } else {
                "secret/hmac"
            };
            out.push(format!("webhook ({auth})"));
        }
        if out.is_empty() {
            out.push("manual".into());
        }
        out
    }

    pub fn target_summary(&self) -> String {
        match self.front_matter.target {
            JobTargetKind::Open => {
                format!("open:{}", self.front_matter.agent.as_deref().unwrap_or("?"))
            }
            JobTargetKind::Pane => format!(
                "pane:{}",
                self.front_matter
                    .pane
                    .map(|id| id.to_string())
                    .unwrap_or_else(|| "?".into())
            ),
            JobTargetKind::Command => "command".into(),
        }
    }

    pub fn schedule_signature(&self) -> Option<String> {
        if let Some(sched) = &self.front_matter.schedule {
            let kind = sched
                .cron
                .as_deref()
                .map(|c| format!("cron:{c}"))
                .or_else(|| sched.every.as_deref().map(|e| format!("every:{e}")))?;
            let tz = sched.timezone.as_deref().unwrap_or("local");
            let cu = match sched.catch_up {
                CatchUpPolicy::Auto => "auto",
                CatchUpPolicy::Skip => "skip",
            };
            return Some(format!("{kind}|{tz}|{cu}"));
        }
        if let Some(once) = &self.front_matter.once {
            return Some(format!("once:{}", once.at));
        }
        None
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct InvalidJobFile {
    pub path: PathBuf,
    /// Rendered when shown, in the language of whoever asks.
    pub error: Message,
}

/// Splits a markdown document starting with `---\n` front matter into `(yaml, body)`.
pub fn split_front_matter(content: &str) -> DaemonResult<(&str, &str)> {
    let content = content.strip_prefix('\u{feff}').unwrap_or(content);
    let rest = content
        .strip_prefix("---\r\n")
        .or_else(|| content.strip_prefix("---\n"))
        .ok_or_else(|| {
            DaemonError::said(agent_text!("daemon.jobs.definition.frontMatterMissing"))
        })?;
    let mut offset = 0usize;
    for line in rest.split_inclusive('\n') {
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed == "---" {
            let yaml = &rest[..offset];
            let body = &rest[offset + line.len()..];
            return Ok((yaml, body));
        }
        offset += line.len();
    }
    if rest.trim_end_matches(['\r', '\n']) == "---" {
        return Ok(("", ""));
    }
    Err(DaemonError::said(agent_text!(
        "daemon.jobs.definition.frontMatterUnterminated"
    )))
}

/// Parses and validates a job definition from markdown text.
pub fn parse_job_markdown(content: &str) -> DaemonResult<(JobFrontMatter, String)> {
    if content.len() > MAX_DEFINITION_BYTES {
        return Err(DaemonError::said(agent_text!(
            "daemon.jobs.definition.fileTooLarge",
            limit = MAX_DEFINITION_BYTES / 1024
        )));
    }
    let (yaml, raw_body) = split_front_matter(content)?;
    let mut fm: JobFrontMatter = serde_saphyr::from_str(yaml).map_err(|error| {
        DaemonError::said(agent_text!(
            "daemon.jobs.definition.frontMatterInvalid",
            error = error
        ))
    })?;
    fm.name = fm.name.trim().to_owned();
    let body = raw_body.trim().to_owned();
    validate_job(&fm, &body)?;
    Ok((fm, body))
}

/// Renders front matter and body back to canonical markdown.
pub fn render_job_markdown(fm: &JobFrontMatter, body: &str) -> DaemonResult<String> {
    let yaml = serde_saphyr::to_string(fm).map_err(|error| {
        DaemonError::said(agent_text!(
            "daemon.jobs.definition.frontMatterUnwritable",
            error = error
        ))
    })?;
    let yaml = yaml.trim_end_matches('\n');
    let body = body.trim();
    if body.is_empty() {
        Ok(format!("---\n{yaml}\n---\n"))
    } else {
        Ok(format!("---\n{yaml}\n---\n{body}\n"))
    }
}

pub fn validate_job(fm: &JobFrontMatter, body: &str) -> DaemonResult<()> {
    if fm.name.is_empty() || fm.name.chars().count() > MAX_NAME_CHARS {
        return Err(DaemonError::said(agent_text!(
            "daemon.jobs.definition.nameLength",
            max = MAX_NAME_CHARS
        )));
    }
    if fm.name.chars().any(char::is_control) {
        return Err(DaemonError::said(agent_text!(
            "daemon.jobs.definition.nameControl"
        )));
    }
    if body.len() > MAX_BODY_BYTES {
        return Err(DaemonError::said(agent_text!(
            "daemon.jobs.definition.bodyTooLarge",
            limit = MAX_BODY_BYTES / 1024
        )));
    }

    if let Some(sched) = &fm.schedule {
        match (&sched.cron, &sched.every) {
            (Some(cron), None) => {
                crate::jobs::schedule::validate_cron(cron, sched.timezone.as_deref())?;
            }
            (None, Some(every)) => {
                let secs = parse_every_secs(every)?;
                if !(MIN_EVERY_SECS..=MAX_EVERY_SECS).contains(&secs) {
                    return Err(DaemonError::said(agent_text!(
                        "daemon.jobs.definition.everyRange",
                        value = every
                    )));
                }
            }
            (Some(_), Some(_)) => {
                return Err(DaemonError::said(agent_text!(
                    "daemon.jobs.definition.scheduleBoth"
                )));
            }
            (None, None) => {
                return Err(DaemonError::said(agent_text!(
                    "daemon.jobs.definition.scheduleNeither"
                )));
            }
        }
    }
    if let Some(once) = &fm.once {
        crate::jobs::schedule::parse_timestamp(&once.at)?;
    }
    if let Some(file) = &fm.file {
        if file.path.trim().is_empty() {
            return Err(DaemonError::said(agent_text!(
                "daemon.jobs.definition.filePathEmpty"
            )));
        }
        if let Some(pattern) = &file.glob {
            glob::Pattern::new(pattern).map_err(|error| {
                DaemonError::said(agent_text!(
                    "daemon.jobs.definition.fileGlobInvalid",
                    pattern = pattern,
                    error = error
                ))
            })?;
        }
        if file.events.is_empty() {
            return Err(DaemonError::said(agent_text!(
                "daemon.jobs.definition.fileEventsEmpty"
            )));
        }
        file.debounce_duration()?;
    }
    if let Some(jt) = &fm.job_trigger
        && jt.job.trim().is_empty()
    {
        return Err(DaemonError::said(agent_text!(
            "daemon.jobs.definition.jobTriggerEmpty"
        )));
    }
    if let Some(hook) = &fm.webhook
        && let Some(verify) = &hook.verify
        && verify.trim().is_empty()
    {
        return Err(DaemonError::said(agent_text!(
            "daemon.jobs.definition.webhookVerifyEmpty"
        )));
    }
    if let Some(gate) = &fm.gate {
        if gate.command.trim().is_empty() {
            return Err(DaemonError::said(agent_text!(
                "daemon.jobs.definition.gateCommandEmpty"
            )));
        }
        gate.timeout_duration()?;
    }

    match fm.target {
        JobTargetKind::Open => {
            if fm.agent.as_deref().is_none_or(|a| a.trim().is_empty()) {
                return Err(DaemonError::said(agent_text!(
                    "daemon.jobs.definition.openNeedsAgent"
                )));
            }
            if fm.cwd.as_deref().is_none_or(|c| c.trim().is_empty()) {
                return Err(DaemonError::said(agent_text!(
                    "daemon.jobs.definition.openNeedsCwd"
                )));
            }
            if body.trim().is_empty() {
                return Err(DaemonError::said(agent_text!(
                    "daemon.jobs.definition.openNeedsBody"
                )));
            }
        }
        JobTargetKind::Pane => {
            if fm.pane.is_none() {
                return Err(DaemonError::said(agent_text!(
                    "daemon.jobs.definition.paneNeedsPane"
                )));
            }
            if body.trim().is_empty() {
                return Err(DaemonError::said(agent_text!(
                    "daemon.jobs.definition.paneNeedsBody"
                )));
            }
            if fm.isolation == IsolationKind::Worktree {
                return Err(DaemonError::said(agent_text!(
                    "daemon.jobs.definition.paneWorktree"
                )));
            }
            if fm.notifications.is_some() {
                return Err(DaemonError::said(agent_text!(
                    "daemon.jobs.definition.notificationsOpenOnly"
                )));
            }
        }
        JobTargetKind::Command => {
            if fm.command.as_deref().is_none_or(|c| c.trim().is_empty()) {
                return Err(DaemonError::said(agent_text!(
                    "daemon.jobs.definition.commandNeedsCommand"
                )));
            }
            if fm.cwd.as_deref().is_none_or(|c| c.trim().is_empty()) {
                return Err(DaemonError::said(agent_text!(
                    "daemon.jobs.definition.commandNeedsCwd"
                )));
            }
            if fm.notifications.is_some() {
                return Err(DaemonError::said(agent_text!(
                    "daemon.jobs.definition.notificationsOpenOnly"
                )));
            }
        }
    }

    if let Some(limit) = fm.daily_limit
        && limit == 0
    {
        return Err(DaemonError::said(agent_text!(
            "daemon.jobs.definition.dailyLimitZero"
        )));
    }
    if let Some(max_runs) = fm.max_runs
        && !(1..=MAX_RUNS_CAP).contains(&max_runs)
    {
        return Err(DaemonError::said(agent_text!(
            "daemon.jobs.definition.maxRunsRange",
            max = MAX_RUNS_CAP
        )));
    }
    if let Some(expires_at) = &fm.expires_at {
        crate::jobs::schedule::parse_timestamp(expires_at)?;
    }
    Ok(())
}

/// Loads every `*.md` job file in `jobs_dir`. Auto-assigns and writes back a UUIDv7 `id` when
/// omitted, and isolates invalid or duplicate files without failing the entire scan.
pub fn load_jobs_dir(jobs_dir: &Path) -> (Vec<LoadedJob>, Vec<InvalidJobFile>) {
    let mut jobs = Vec::new();
    let mut invalid = Vec::new();
    let Ok(entries) = std::fs::read_dir(jobs_dir) else {
        return (jobs, invalid);
    };
    let mut paths: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.is_file()
                && path
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
                && !path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.starts_with('.'))
        })
        .collect();
    paths.sort();

    let mut seen_ids = HashSet::new();
    let mut seen_names = HashSet::new();

    for path in paths {
        let meta = match std::fs::metadata(&path) {
            Ok(meta) => meta,
            Err(error) => {
                invalid.push(InvalidJobFile {
                    path,
                    error: agent_text!("daemon.jobs.definition.fileUnreadable", error = error)
                        .into(),
                });
                continue;
            }
        };
        if meta.len() > MAX_DEFINITION_BYTES as u64 {
            invalid.push(InvalidJobFile {
                path,
                error: agent_text!(
                    "daemon.jobs.definition.fileTooLarge",
                    limit = MAX_DEFINITION_BYTES / 1024
                )
                .into(),
            });
            continue;
        }
        let mut content = match std::fs::read_to_string(&path) {
            Ok(content) => content,
            Err(error) => {
                invalid.push(InvalidJobFile {
                    path,
                    error: agent_text!("daemon.jobs.definition.fileNotText", error = error).into(),
                });
                continue;
            }
        };
        let (mut fm, body) = match parse_job_markdown(&content) {
            Ok(parsed) => parsed,
            Err(error) => {
                invalid.push(InvalidJobFile {
                    path,
                    error: error.message(),
                });
                continue;
            }
        };
        let id = match fm.id {
            Some(id) => id,
            None => {
                let assigned = Uuid::now_v7();
                fm.id = Some(assigned);
                match render_job_markdown(&fm, &body).and_then(|rendered| {
                    replace_definition(&path, &content, &rendered)?;
                    Ok(rendered)
                }) {
                    Ok(rendered) => content = rendered,
                    Err(error) => {
                        invalid.push(InvalidJobFile {
                            path,
                            error: error.message(),
                        });
                        continue;
                    }
                }
                assigned
            }
        };
        if !seen_ids.insert(id) {
            invalid.push(InvalidJobFile {
                path,
                error: agent_text!("daemon.jobs.definition.duplicateId", id = id).into(),
            });
            continue;
        }
        let key = fm.name.to_lowercase();
        if !seen_names.insert(key) {
            invalid.push(InvalidJobFile {
                path,
                error: agent_text!("daemon.jobs.definition.duplicateName", name = fm.name).into(),
            });
            continue;
        }
        jobs.push(LoadedJob {
            source: content.into(),
            id,
            path,
            front_matter: fm,
            body,
        });
    }
    (jobs, invalid)
}

/// Converts a job name into a safe cross-platform `.md` filename stem (preserving Unicode letters
/// and digits so non-ASCII job names stay readable on disk).
pub fn slug_for_name(name: &str, id: Uuid) -> String {
    let mut slug = String::new();
    let mut char_count = 0usize;
    let mut last_dash = false;
    for ch in name.chars() {
        if ch.is_alphanumeric() {
            for lower in ch.to_lowercase() {
                if char_count >= 48 {
                    break;
                }
                slug.push(lower);
                char_count += 1;
            }
            last_dash = false;
        } else if !last_dash && !slug.is_empty() && char_count < 48 {
            slug.push('-');
            char_count += 1;
            last_dash = true;
        }
        if char_count >= 48 {
            break;
        }
    }
    let trimmed = slug.trim_matches(['-', '.']);
    if trimmed.is_empty() || is_windows_reserved_stem(trimmed) {
        let short = &id.simple().to_string()[..8];
        format!("job-{short}")
    } else {
        trimmed.to_owned()
    }
}

fn is_windows_reserved_stem(stem: &str) -> bool {
    matches!(
        stem.to_ascii_uppercase().as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

/// Parses a duration string like `500ms`, `5s`, `15m`, `2h`, `7d` into milliseconds.
pub fn parse_duration_ms(raw: &str) -> DaemonResult<u64> {
    let s = raw.trim();
    let (num_str, multiplier) = if let Some(n) = s.strip_suffix("ms") {
        (n, 1u64)
    } else if let Some(n) = s.strip_suffix('s') {
        (n, 1_000u64)
    } else if let Some(n) = s.strip_suffix('m') {
        (n, 60_000u64)
    } else if let Some(n) = s.strip_suffix('h') {
        (n, 3_600_000u64)
    } else if let Some(n) = s.strip_suffix('d') {
        (n, 86_400_000u64)
    } else {
        return Err(DaemonError::said(agent_text!(
            "daemon.jobs.definition.durationUnit",
            value = raw
        )));
    };
    let value: u64 = num_str.trim().parse().map_err(|_| {
        DaemonError::said(agent_text!(
            "daemon.jobs.definition.durationNumber",
            value = raw
        ))
    })?;
    if value == 0 {
        return Err(DaemonError::said(agent_text!(
            "daemon.jobs.definition.durationZero",
            value = raw
        )));
    }
    value.checked_mul(multiplier).ok_or_else(|| {
        DaemonError::said(agent_text!(
            "daemon.jobs.definition.durationOverflow",
            value = raw
        ))
    })
}

pub fn parse_every_secs(raw: &str) -> DaemonResult<u64> {
    let ms = parse_duration_ms(raw)?;
    if ms % 1000 != 0 {
        return Err(DaemonError::said(agent_text!(
            "daemon.jobs.definition.everyWhole",
            value = raw
        )));
    }
    Ok(ms / 1000)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_round_trips_and_validates_job_markdown() {
        let md = "---\nname: Daily PR Review\nschedule:\n  cron: \"0 9 * * 1-5\"\n  timezone: Asia/Seoul\ngate:\n  command: \"gh pr list\"\n  when: changed\nagent: claude\ncwd: /repo\nworkspace: Reviews\noverlap: skip\ndailyLimit: 10\n---\n열린 PR을 요약해줘.\n";
        let (mut fm, body) = parse_job_markdown(md).unwrap();
        assert_eq!(fm.name, "Daily PR Review");
        assert!(fm.enabled);
        assert_eq!(fm.target, JobTargetKind::Open);
        assert_eq!(fm.agent.as_deref(), Some("claude"));
        assert_eq!(body, "열린 PR을 요약해줘.");

        fm.id = Some(Uuid::now_v7());
        let rendered = render_job_markdown(&fm, &body).unwrap();
        let (fm2, body2) = parse_job_markdown(&rendered).unwrap();
        assert_eq!(fm, fm2);
        assert_eq!(body, body2);
    }

    #[test]
    fn rejects_invalid_definitions() {
        // Missing agent for target: open
        let missing_agent = "---\nname: Bad\ncwd: /repo\n---\nhi\n";
        assert!(parse_job_markdown(missing_agent).is_err());

        // Both cron and every
        let both_sched = "---\nname: Bad\nschedule:\n  cron: \"0 9 * * *\"\n  every: 5m\nagent: codex\ncwd: /repo\n---\nhi\n";
        assert!(parse_job_markdown(both_sched).is_err());

        // Worktree on pane target
        let pane_id = PaneId::new();
        let bad_iso = format!(
            "---\nname: Bad\ntarget: pane\npane: {pane_id}\nisolation: worktree\n---\ncheck in\n"
        );
        assert!(parse_job_markdown(&bad_iso).is_err());

        // maxRuns > 500
        let too_many = "---\nname: Bad\nagent: codex\ncwd: /repo\nmaxRuns: 501\n---\nhi\n";
        assert!(parse_job_markdown(too_many).is_err());
    }

    #[test]
    fn slug_preserves_unicode_and_guards_reserved_names() {
        let id = Uuid::now_v7();
        let fallback = format!("job-{}", &id.simple().to_string()[..8]);
        assert_eq!(slug_for_name("현재 시각 알림", id), "현재-시각-알림");
        assert_eq!(slug_for_name("인사 알림 161109", id), "인사-알림-161109");
        assert_eq!(slug_for_name("Daily PR Review!", id), "daily-pr-review");
        assert_eq!(slug_for_name("   ...///  ", id), fallback);
        assert_eq!(slug_for_name("CON", id), fallback);
        assert_eq!(slug_for_name("nul", id), fallback);
    }

    #[test]
    fn load_jobs_dir_assigns_id_and_isolates_invalid_files() {
        let dir = std::env::temp_dir().join(format!("stoa-jobs-def-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("good.md"),
            "---\nname: Good Job\ntarget: command\ncommand: echo hi\ncwd: /tmp\n---\n",
        )
        .unwrap();
        std::fs::write(dir.join("broken.md"), "not front matter").unwrap();
        std::fs::write(dir.join(".hidden.md"), "ignored").unwrap();

        let (jobs, invalid) = load_jobs_dir(&dir);
        assert_eq!(jobs.len(), 1);
        assert_eq!(invalid.len(), 1);
        assert_eq!(jobs[0].name(), "Good Job");
        let persisted = std::fs::read_to_string(dir.join("good.md")).unwrap();
        assert!(persisted.contains(&jobs[0].id.to_string()));

        // Reload keeps the exact same id.
        let (jobs2, invalid2) = load_jobs_dir(&dir);
        assert_eq!(jobs2.len(), 1);
        assert_eq!(invalid2.len(), 1);
        assert_eq!(jobs2[0].id, jobs[0].id);
        let job = &jobs[0];
        let edited = persisted.replace("echo hi", "echo changed");
        std::fs::write(&job.path, &edited).unwrap();
        assert!(job.replace(&persisted).is_err());
        assert_eq!(std::fs::read_to_string(&job.path).unwrap(), edited);
        std::fs::remove_file(&job.path).unwrap();
        assert!(job.replace(&persisted).is_err());
        assert!(!job.path.exists());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn parses_durations_and_slugs() {
        assert_eq!(parse_duration_ms("500ms").unwrap(), 500);
        assert_eq!(parse_duration_ms("5s").unwrap(), 5_000);
        assert_eq!(parse_duration_ms("15m").unwrap(), 900_000);
        assert_eq!(parse_duration_ms("2h").unwrap(), 7_200_000);
        assert_eq!(parse_duration_ms("7d").unwrap(), 604_800_000);
        assert!(parse_duration_ms("0s").is_err());
        assert!(parse_duration_ms("10x").is_err());

        let id = Uuid::now_v7();
        assert_eq!(slug_for_name("Daily PR Review!", id), "daily-pr-review");
        assert_eq!(slug_for_name("매일 리뷰", id), "매일-리뷰");
        assert!(slug_for_name("!!!", id).starts_with("job-"));
    }

    #[test]
    fn notifications_front_matter_is_valid_only_for_open_target() {
        let open_md = "---\nname: Quiet Review\ntarget: open\nagent: codex\ncwd: /tmp\nnotifications: questions\n---\nReview latest commit.\n";
        let (fm, _) = parse_job_markdown(open_md).unwrap();
        assert_eq!(fm.notifications, Some(AgentNotificationMode::Questions));
        let rendered = render_job_markdown(&fm, "Review latest commit.").unwrap();
        assert!(rendered.contains("notifications: questions"));

        let cmd_md = "---\nname: Bad Cmd\ntarget: command\ncommand: echo hi\ncwd: /tmp\nnotifications: questions\n---\n";
        assert!(parse_job_markdown(cmd_md).is_err());
    }
}
