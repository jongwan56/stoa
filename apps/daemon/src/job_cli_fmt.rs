//! Human-readable and JSON formatting for `stoa job ...`.
use stoa_daemon::{
    error::DaemonResult,
    jobs::rpc::{
        LocalJobCreateResponse, LocalJobDeleteResponse, LocalJobHookResponse, LocalJobListResponse,
        LocalJobPathResponse, LocalJobRunRecord, LocalJobRunResponse, LocalJobRunsResponse,
        LocalJobShowResponse, LocalJobSummaryResponse,
    },
};

use stoa_protocol::LocalizedText;

use crate::pane_cli_fmt::print_json;

pub fn print_job_list(list: &LocalJobListResponse, json: bool) -> DaemonResult<()> {
    if json {
        return print_json(list);
    }
    if list.jobs.is_empty() && list.invalid.is_empty() {
        println!("No jobs configured in {}.", list.jobs_dir.display());
        return Ok(());
    }
    for job in &list.jobs {
        let status = if job.enabled { "enabled" } else { "disabled" };
        let active = if job.active_runs > 0 {
            format!(", active:{}", job.active_runs)
        } else {
            String::new()
        };
        let gate = if job.has_gate { ", gate" } else { "" };
        println!(
            "{}  [{status}{gate}{active}]  {} -> {}",
            job.name,
            job.triggers.join(", "),
            job.target
        );
        let mut meta = vec![format!("id: {}", job.id)];
        if let Some(next) = job.next_run_at.as_deref() {
            meta.push(format!("next: {}", display_ts(next)));
        }
        if let Some(last_at) = job.last_run_at.as_deref() {
            let state = job.last_run_state.as_deref().unwrap_or("?");
            meta.push(format!("last: {state} @ {}", display_ts(last_at)));
        }
        meta.push(format!("runs: {}", job.total_runs));
        println!("  {}", meta.join("  |  "));
        println!("  file: {}", job.path.display());
    }
    if !list.invalid.is_empty() {
        println!("\nInvalid job files:");
        for invalid in &list.invalid {
            println!("  {}: {}", invalid.path.display(), invalid.error);
        }
    }
    Ok(())
}

pub fn print_job_show(show: &LocalJobShowResponse, json: bool) -> DaemonResult<()> {
    if json {
        return print_json(show);
    }
    let j = &show.job;
    println!(
        "Job: {} ({}) [{}]",
        j.name,
        j.id,
        if j.enabled { "enabled" } else { "disabled" }
    );
    println!("File: {}", j.path.display());
    println!("Triggers: {}", j.triggers.join(", "));
    println!("Target: {}", j.target);
    if let Some(cwd) = &j.cwd {
        println!("CWD: {cwd}");
    }
    if let Some(ws) = &j.workspace {
        println!("Workspace: {ws}");
    }
    if let Some(next) = j.next_run_at.as_deref() {
        println!("Next run: {}", display_ts(next));
    }
    if let Some(gate) = &show.gate_state {
        let outcome = gate.last_outcome.as_deref().unwrap_or("-");
        let checked = gate
            .last_checked_at
            .as_deref()
            .map(display_ts)
            .unwrap_or_else(|| "-".into());
        println!("Gate: {outcome} (checked {checked})");
    }
    if let Some(url) = &show.webhook_url {
        let auth = show.webhook_auth.as_deref().unwrap_or("secret/hmac");
        println!("Webhook: {url} ({auth}; run `stoa job hook` for secret)");
    }
    if let Some(anchor) = &show.pane_anchor {
        println!(
            "Pane anchor: {} (provider: {}, session: {})",
            anchor.pane_id,
            anchor.provider.as_deref().unwrap_or("-"),
            anchor.provider_session_id.as_deref().unwrap_or("-")
        );
    }
    if !show.body.is_empty() {
        println!("\nPrompt:\n{}", show.body);
    }
    if !show.recent_runs.is_empty() {
        println!("\nRecent runs:");
        for run in &show.recent_runs {
            print_run_line(run);
        }
    }
    Ok(())
}

pub fn print_job_create(created: &LocalJobCreateResponse, json: bool) -> DaemonResult<()> {
    print_job_mutation("Created", created, json)
}

pub fn print_job_update(updated: &LocalJobCreateResponse, json: bool) -> DaemonResult<()> {
    print_job_mutation("Updated", updated, json)
}

fn print_job_mutation(verb: &str, resp: &LocalJobCreateResponse, json: bool) -> DaemonResult<()> {
    if json {
        return print_json(resp);
    }
    println!("{verb} job `{}` ({})", resp.job.name, resp.job.id);
    println!("  file: {}", resp.job.path.display());
    println!("  triggers: {}", resp.job.triggers.join(", "));
    println!("  target: {}", resp.job.target);
    if let Some(next) = resp.job.next_run_at.as_deref() {
        println!("  next run: {}", display_ts(next));
    }
    if let Some(hook) = &resp.webhook {
        println!();
        print_hook_details(hook);
    }
    Ok(())
}

pub fn print_job_summary(resp: &LocalJobSummaryResponse, json: bool) -> DaemonResult<()> {
    if json {
        return print_json(resp);
    }
    let job = &resp.job;
    println!(
        "Job `{}` ({}) is now {}.",
        job.name,
        job.id,
        if job.enabled { "enabled" } else { "disabled" }
    );
    if let Some(next) = job.next_run_at.as_deref() {
        println!("  next run: {}", display_ts(next));
    }
    Ok(())
}

pub fn print_job_run(resp: &LocalJobRunResponse, json: bool) -> DaemonResult<()> {
    if json {
        return print_json(resp);
    }
    let r = &resp.run;
    println!(
        "Job `{}` run #{} ({}) -> {}",
        r.job_name, r.run_number, r.id, r.state
    );
    if let Some(pane_id) = r.pane_id {
        println!("  pane: {pane_id}");
    }
    if let Some(summary) = summary(r) {
        println!("  detail: {summary}");
    }
    if let Some(error) = error(r) {
        println!("  error: {error}");
    }
    Ok(())
}

pub fn print_job_runs(resp: &LocalJobRunsResponse, json: bool) -> DaemonResult<()> {
    if json {
        return print_json(resp);
    }
    if resp.runs.is_empty() {
        println!("No job runs recorded.");
        return Ok(());
    }
    for run in &resp.runs {
        print_run_line(run);
    }
    Ok(())
}

pub fn print_job_hook(hook: &LocalJobHookResponse, json: bool) -> DaemonResult<()> {
    if json {
        return print_json(hook);
    }
    println!("Job: {} ({})", hook.job_name, hook.job_id);
    print_hook_details(hook);
    println!("{}", stoa_text::text!("daemon.jobs.webhookUnencrypted"));
    Ok(())
}

pub fn print_job_delete(deleted: &LocalJobDeleteResponse, json: bool) -> DaemonResult<()> {
    if json {
        return print_json(deleted);
    }
    println!(
        "Deleted job `{}` ({}) [{}].",
        deleted.name,
        deleted.id,
        deleted.path.display()
    );
    Ok(())
}

pub fn print_job_path(paths: &LocalJobPathResponse, json: bool) -> DaemonResult<()> {
    if json {
        return print_json(paths);
    }
    println!("config: {}", paths.config_dir.display());
    println!("state:  {}", paths.state_dir.display());
    Ok(())
}

fn print_hook_details(hook: &LocalJobHookResponse) {
    println!("Webhook URL:  {}", hook.url);
    println!("Auth mode:    {}", hook.auth_mode);
    println!("Secret:       {}", hook.secret);
    if hook.auth_mode == "urlOnly" {
        println!("Example:      curl -X POST '{}'", hook.url);
    } else {
        println!(
            "Example:      curl -X POST -H 'Authorization: Bearer {}' -H 'Content-Type: application/json' -d '{{}}' '{}'",
            hook.secret, hook.url
        );
    }
}

fn print_run_line(run: &LocalJobRunRecord) {
    let mut parts = vec![
        format!("#{}", run.run_number),
        run.job_name.clone(),
        format!("[{}]", run.state),
        format!("via {}", run.trigger_kind),
        display_ts(&run.started_at),
    ];
    if let Some(pane_id) = run.pane_id {
        parts.push(format!("pane:{pane_id}"));
    }
    if let Some(code) = run.exit_code {
        parts.push(format!("exit:{code}"));
    }
    println!("  {}", parts.join("  "));
    if let Some(err) = error(run) {
        println!("    error: {err}");
    } else if let Some(summary) = summary(run) {
        println!("    {}", summary.lines().next().unwrap_or(&summary));
    }
}

/// A run's summary in this command's language: the Host's sentence it keeps, rendered here, since
/// the stored words are in the language of whichever device started the run.
fn summary(run: &LocalJobRunRecord) -> Option<String> {
    run.summary_localized
        .as_ref()
        .map(LocalizedText::render)
        .or_else(|| run.summary.clone())
}

/// A run's error in this command's language, as [`summary`].
fn error(run: &LocalJobRunRecord) -> Option<String> {
    run.error_localized
        .as_ref()
        .map(LocalizedText::render)
        .or_else(|| run.error.clone())
}

fn display_ts(rfc3339: &str) -> String {
    if let Some((date, time)) = rfc3339.split_once('T') {
        format!("{date} {time}")
    } else {
        rfc3339.to_owned()
    }
}
