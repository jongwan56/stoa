//! Human-readable and JSON formatting for `stoa agent list/info` and `stoa pane ...`.
use serde::Serialize;
use serde_json::Value;
use stoa_daemon::agent::{
    LocalAgentInfoResponse, LocalPaneCloseResponse, LocalPaneListResponse, LocalPaneOpenResponse,
    LocalPanePendingRequest, LocalPaneReadResponse, LocalPaneSendResponse, LocalPaneSetResponse,
    LocalPaneSettings, LocalPaneStatus, LocalPaneStopResponse, LocalPaneWaitResponse,
    LocalPaneWaitStatus,
};
use stoa_daemon::error::DaemonResult;
use stoa_protocol::HostAgentInventory;

pub fn print_json<T: Serialize>(value: &T) -> DaemonResult<()> {
    println!("{}", serde_json::to_string_pretty(value)?);
    Ok(())
}

pub fn print_agent_list(inventory: &HostAgentInventory, json: bool) -> DaemonResult<()> {
    if json {
        return print_json(inventory);
    }
    if let Some(error) = &inventory.search_path_error {
        eprintln!("The login shell PATH could not be read ({error}); the inherited PATH was used.");
    }
    for agent in &inventory.agents {
        let state = match (agent.enabled, agent.available) {
            (false, _) => "disabled",
            (true, true) => "available",
            (true, false) => "unavailable",
        };
        println!("{}\t{state}\t{}", agent.id, agent.label);
    }
    Ok(())
}

pub fn print_agent_info(info: &LocalAgentInfoResponse, json: bool) -> DaemonResult<()> {
    if json {
        return print_json(info);
    }
    let state = match (info.enabled, info.available) {
        (false, _) => "disabled",
        (true, true) => "available",
        (true, false) => "unavailable",
    };
    println!("Agent: {} ({}) [{state}]", info.id, info.label);
    println!("CWD: {}", info.cwd.display());
    if let Some(error) = &info.error {
        println!("Error: {error}");
    }
    if let Some(mode) = &info.default_mode_id {
        println!("Default mode: {mode}");
    }
    if !info.modes.is_empty() {
        println!("\nModes:");
        for mode in &info.modes {
            let default_mark = if info.default_mode_id.as_deref() == Some(mode.id.as_str()) {
                " (default)"
            } else {
                ""
            };
            match &mode.description {
                Some(desc) if !desc.is_empty() => {
                    println!("  {}\t{}{default_mark} — {desc}", mode.id, mode.label);
                }
                _ => println!("  {}\t{}{default_mark}", mode.id, mode.label),
            }
        }
    }
    if !info.models.is_empty() {
        println!("\nModels:");
        for model in &info.models {
            let default_mark = if model.is_default { " (default)" } else { "" };
            let efforts: Vec<String> = model
                .thinking_options
                .iter()
                .map(|opt| {
                    if model.default_thinking_option_id.as_deref() == Some(opt.id.as_str()) {
                        format!("{}*", opt.id)
                    } else {
                        opt.id.clone()
                    }
                })
                .collect();
            if efforts.is_empty() {
                println!("  {}\t{}{default_mark}", model.id, model.label);
            } else {
                println!(
                    "  {}\t{}{default_mark}\teffort: [{}]",
                    model.id,
                    model.label,
                    efforts.join(", ")
                );
            }
        }
    }
    if !info.options.is_empty() {
        println!("\nOptions (--option key=value):");
        for opt in &info.options {
            let choices: Vec<&str> = opt.choices.iter().map(|c| c.id.as_str()).collect();
            let current = opt
                .current_value
                .as_ref()
                .map(format_json_scalar)
                .unwrap_or_else(|| "-".into());
            if choices.is_empty() {
                println!(
                    "  {}\t{} ({}, current: {current})",
                    opt.id, opt.label, opt.kind
                );
            } else {
                println!(
                    "  {}\t{} ({}: [{}], current: {current})",
                    opt.id,
                    opt.label,
                    opt.kind,
                    choices.join(", ")
                );
            }
        }
    }
    if !info.image_mime_types.is_empty() {
        println!("\nImages: {}", info.image_mime_types.join(", "));
    } else {
        println!("\nImages: unsupported");
    }
    Ok(())
}

pub fn print_pane_list(list: &LocalPaneListResponse, json: bool) -> DaemonResult<()> {
    if json {
        return print_json(list);
    }
    if list.workspaces.is_empty() {
        println!("No matching panes.");
        return Ok(());
    }
    for workspace in &list.workspaces {
        println!("Workspace {}  {}", workspace.id, workspace.title);
        for tab in &workspace.tabs {
            println!("  Tab {}  {}", tab.id, tab.title);
            for pane in &tab.panes {
                let mut tags = Vec::new();
                if let Some(provider) = &pane.provider {
                    tags.push(provider.clone());
                } else {
                    tags.push(pane.kind.clone());
                }
                if let Some(status) = pane.status {
                    tags.push(status_label(status).into());
                }
                if pane.current {
                    tags.push("current".into());
                }
                if pane.pending_requests > 0 {
                    tags.push(format!("pending:{}", pane.pending_requests));
                }
                if pane.background_tasks > 0 {
                    tags.push(format!("bg:{}", pane.background_tasks));
                }
                if pane.notifications == Some(stoa_protocol::AgentNotificationMode::Questions) {
                    tags.push("notifications:questions".into());
                }
                println!(
                    "    Pane {}  [{}]  {}",
                    pane.id,
                    tags.join(", "),
                    pane.title
                );
                if let Some(url) = &pane.url {
                    println!("      url: {url}");
                }
                if let Some(cwd) = &pane.cwd {
                    println!("      cwd: {cwd}");
                }
                if let Some(session_id) = &pane.provider_session_id {
                    println!("      session: {session_id}");
                }
                if let Some(opened_by) = &pane.opened_by {
                    println!("      opened_by: {opened_by}");
                }
                if let Some(preview) = &pane.last_preview {
                    println!("      last: {preview}");
                }
            }
        }
    }
    Ok(())
}

pub fn print_pane_open(opened: &LocalPaneOpenResponse, json: bool) -> DaemonResult<()> {
    if json {
        return print_json(opened);
    }
    println!("Pane {} ready ({})", opened.pane_id, opened.provider);
    if let Some(url) = &opened.url {
        println!("  url: {url}");
    }
    println!("  workspace: {}", opened.workspace_id);
    println!("  tab: {}", opened.tab_id);
    println!("  session: {}", opened.session_id);
    println!("  cwd: {}", opened.cwd.display());
    if opened.notifications != stoa_protocol::AgentNotificationMode::All {
        println!("  notifications: {}", opened.notifications.as_str());
    }
    if let Some(settings) = &opened.settings {
        print_settings(settings);
    }
    if let Some(cursor) = &opened.cursor {
        println!("  cursor: {cursor}");
    }
    if let Some(wait) = &opened.wait {
        println!();
        print_pane_wait(wait, false)?;
    }
    Ok(())
}

pub fn print_pane_set(updated: &LocalPaneSetResponse, json: bool) -> DaemonResult<()> {
    if json {
        return print_json(updated);
    }
    let has_session_settings = updated.settings.model.is_some()
        || updated.settings.mode.is_some()
        || updated.settings.effort.is_some()
        || !updated.settings.options.is_empty();
    if has_session_settings {
        println!("Updated Pane {} (session-only):", updated.pane_id);
        print_settings(&updated.settings);
    } else {
        println!("Updated Pane {}:", updated.pane_id);
    }
    if let Some(notifications) = updated.notifications {
        println!("  notifications: {}", notifications.as_str());
    }
    if let Some(notice) = &updated.notice {
        println!("  notice: {notice}");
    }
    Ok(())
}

pub fn print_pane_send(sent: &LocalPaneSendResponse, json: bool) -> DaemonResult<()> {
    if json {
        return print_json(sent);
    }
    println!("Sent to Pane {} (cursor: {})", sent.pane_id, sent.cursor);
    if let Some(wait) = &sent.wait {
        println!();
        print_pane_wait(wait, false)?;
    }
    Ok(())
}

pub fn print_pane_wait(waited: &LocalPaneWaitResponse, json: bool) -> DaemonResult<()> {
    if json {
        return print_json(waited);
    }
    println!(
        "Pane {} -> {} (cursor: {})",
        waited.pane_id,
        wait_status_label(waited.status),
        waited.cursor
    );
    let mut path_parts: Vec<&str> = Vec::new();
    if let Some(ws) = waited.workspace_title.as_deref().filter(|s| !s.is_empty()) {
        path_parts.push(ws);
    }
    if let Some(tab) = waited.tab_title.as_deref().filter(|s| !s.is_empty()) {
        path_parts.push(tab);
    }
    if let Some(pane) = waited.pane_title.as_deref().filter(|s| !s.is_empty()) {
        path_parts.push(pane);
    }
    if !path_parts.is_empty() || waited.provider.is_some() {
        let joined = path_parts.join(" / ");
        match (&waited.provider, joined.is_empty()) {
            (Some(provider), false) => println!("Location: {joined} [{provider}]"),
            (Some(provider), true) => println!("Provider: {provider}"),
            (None, false) => println!("Location: {joined}"),
            (None, true) => {}
        }
    }
    if let Some(reason) = &waited.reason {
        println!("Reason: {reason}");
    }
    if !waited.pending_requests.is_empty() {
        println!("Pending user requests:");
        print_pending_requests(&waited.pending_requests);
    }
    if !waited.background_tasks.is_empty() {
        println!("Background tasks:");
        for task in &waited.background_tasks {
            println!("  [{}] {}", task.kind, task.description);
        }
    }
    if let Some(message) = &waited.last_message {
        println!("\n{message}");
    }
    Ok(())
}

pub fn print_pane_read(read: &LocalPaneReadResponse, json: bool) -> DaemonResult<()> {
    if json {
        return print_json(read);
    }
    println!(
        "Pane {} ({}, {}, showing {}/{} turns)",
        read.pane_id,
        read.provider,
        status_label(read.status),
        read.turns.len(),
        read.total_turns
    );
    for (index, turn) in read.turns.iter().enumerate() {
        let turn_num = read.total_turns - read.turns.len() + index + 1;
        println!("\n--- Turn {turn_num} ---");
        let has_tool_entries = turn.entries.iter().any(|entry| entry.kind == "tool");
        for entry in &turn.entries {
            match entry.kind.as_str() {
                "user" => {
                    let who = entry.name.as_deref().unwrap_or("User");
                    println!("[{who}]");
                    if let Some(text) = &entry.text
                        && !text.is_empty()
                    {
                        println!("{text}");
                    }
                    if !entry.images.is_empty() {
                        println!("[images: {}]", entry.images.join(", "));
                    }
                }
                "assistant" => {
                    println!("[Assistant]");
                    if let Some(text) = &entry.text {
                        println!("{text}");
                    }
                }
                "tool" => {
                    let name = entry.name.as_deref().unwrap_or("tool");
                    let status = entry.status.as_deref().unwrap_or("done");
                    match &entry.summary {
                        Some(summary) => println!("  * {name} ({status}): {summary}"),
                        None => println!("  * {name} ({status})"),
                    }
                    if let Some(error) = &entry.error {
                        println!("    error: {error}");
                    }
                    if let Some(detail) = &entry.detail {
                        println!("    detail: {detail}");
                    }
                }
                "error" => {
                    println!("[Error] {}", entry.text.as_deref().unwrap_or_default());
                }
                "turn_outcome" => {
                    if let Some(label) = &entry.text {
                        println!("[{label}]");
                    }
                }
                "notice" => {
                    println!("[Notice] {}", entry.text.as_deref().unwrap_or_default());
                }
                other => {
                    println!("[{other}] {}", entry.text.as_deref().unwrap_or_default());
                }
            }
        }
        if !has_tool_entries && turn.tool_calls > 0 {
            let noun = if turn.tool_calls == 1 {
                "tool call"
            } else {
                "tool calls"
            };
            println!(
                "  [{} {noun} omitted; pass --tools to include]",
                turn.tool_calls
            );
        }
    }
    if !read.pending_requests.is_empty() {
        println!("\nPending user requests:");
        print_pending_requests(&read.pending_requests);
    }
    if read.truncated {
        println!("\n[output truncated to --max-chars]");
    }
    Ok(())
}

pub fn print_pane_stop(stopped: &LocalPaneStopResponse, json: bool) -> DaemonResult<()> {
    if json {
        return print_json(stopped);
    }
    println!("Stopped Pane {}.", stopped.pane_id);
    Ok(())
}

pub fn print_pane_close(closed: &LocalPaneCloseResponse, json: bool) -> DaemonResult<()> {
    if json {
        return print_json(closed);
    }
    if closed.closed {
        println!("Closed Pane {}.", closed.pane_id);
    } else {
        println!("Pane {} was already closed.", closed.pane_id);
    }
    Ok(())
}

fn print_settings(settings: &LocalPaneSettings) {
    if let Some(model) = &settings.model {
        println!("  model: {model}");
    }
    if let Some(mode) = &settings.mode {
        println!("  mode: {mode}");
    }
    if let Some(effort) = &settings.effort {
        println!("  effort: {effort}");
    }
    for (key, value) in &settings.options {
        println!("  option {key}: {}", format_json_scalar(value));
    }
}

fn print_pending_requests(requests: &[LocalPanePendingRequest]) {
    for req in requests {
        let title = req.title.as_deref().unwrap_or(&req.id);
        match &req.description {
            Some(desc) if !desc.is_empty() => println!("  [{}] {title}: {desc}", req.kind),
            _ => println!("  [{}] {title}", req.kind),
        }
    }
}

fn status_label(status: LocalPaneStatus) -> &'static str {
    match status {
        LocalPaneStatus::Idle => "idle",
        LocalPaneStatus::Running => "running",
        LocalPaneStatus::WaitingApproval => "waiting_approval",
        LocalPaneStatus::BackgroundTasks => "background_tasks",
        LocalPaneStatus::Recovering => "recovering",
        LocalPaneStatus::Error => "error",
        LocalPaneStatus::Unavailable => "unavailable",
    }
}

fn wait_status_label(status: LocalPaneWaitStatus) -> &'static str {
    match status {
        LocalPaneWaitStatus::Completed => "completed",
        LocalPaneWaitStatus::BackgroundTasks => "background_tasks",
        LocalPaneWaitStatus::WaitingApproval => "waiting_approval",
        LocalPaneWaitStatus::Failed => "failed",
        LocalPaneWaitStatus::Aborted => "aborted",
        LocalPaneWaitStatus::Unavailable => "unavailable",
        LocalPaneWaitStatus::Timeout => "timeout",
    }
}

fn format_json_scalar(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        other => other.to_string(),
    }
}
