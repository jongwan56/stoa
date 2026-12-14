//! What runs in a Terminal's shell, by executable name only, for the Pane identity facts the
//! Daemon asks the Terminal Host for. This runs in the Terminal Host.
use std::time::Duration;

#[cfg(windows)]
use serde_json::Value;

/// Only executable names, never command arguments or process environment.
pub async fn process_workloads() -> Vec<(u32, u32, u64, String)> {
    #[cfg(unix)]
    {
        let mut command = crate::process::async_command("ps");
        command
            .args(["-axo", "pid=,ppid=,etime=,comm="])
            .kill_on_drop(true);
        let Ok(Ok(output)) = tokio::time::timeout(Duration::from_secs(3), command.output()).await
        else {
            return Vec::new();
        };
        String::from_utf8_lossy(&output.stdout)
            .lines()
            .filter_map(|line| {
                let mut fields = line.split_whitespace();
                let pid = fields.next()?.parse().ok()?;
                let parent = fields.next()?.parse().ok()?;
                let elapsed = fields.next()?;
                let seconds = elapsed
                    .split(':')
                    .try_fold(0_u64, |total, part| {
                        part.parse::<u64>()
                            .ok()
                            .map(|part| total.saturating_mul(60).saturating_add(part))
                    })
                    .unwrap_or(86_400);
                let name = std::path::Path::new(fields.next()?)
                    .file_name()?
                    .to_string_lossy()
                    .chars()
                    .take(80)
                    .collect();
                Some((pid, parent, seconds, name))
            })
            .collect()
    }
    #[cfg(windows)]
    {
        let mut command = crate::process::async_command("powershell.exe");
        command.args(["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,@{Name='Age';Expression={[int]((Get-Date)-$_.CreationDate).TotalSeconds}} | ConvertTo-Json -Compress"]).kill_on_drop(true);
        let Ok(Ok(output)) = tokio::time::timeout(Duration::from_secs(3), command.output()).await
        else {
            return Vec::new();
        };
        let Ok(rows) = serde_json::from_slice::<Vec<Value>>(&output.stdout) else {
            return Vec::new();
        };
        rows.iter()
            .filter_map(|row| {
                Some((
                    u32::try_from(row["ProcessId"].as_u64()?).ok()?,
                    u32::try_from(row["ParentProcessId"].as_u64()?).ok()?,
                    row["Age"].as_u64()?,
                    row["Name"].as_str()?.to_owned(),
                ))
            })
            .collect()
    }
}

pub fn descendant_workloads(root: u32, processes: &[(u32, u32, u64, String)]) -> Vec<String> {
    let mut descendants = std::collections::HashSet::from([root]);
    for _ in 0..32 {
        let before = descendants.len();
        for (pid, parent, _, _) in processes {
            if descendants.contains(parent) {
                descendants.insert(*pid);
            }
        }
        if descendants.len() == before {
            break;
        }
    }
    let mut names = std::collections::BTreeSet::new();
    for (pid, _, elapsed, name) in processes {
        if *pid != root
            && descendants.contains(pid)
            && *elapsed >= 20
            && !matches!(
                name.as_str(),
                "zsh"
                    | "bash"
                    | "sh"
                    | "fish"
                    | "ps"
                    | "sleep"
                    | "cmd.exe"
                    | "powershell.exe"
                    | "pwsh.exe"
                    | "conhost.exe"
            )
        {
            names.insert(name.clone());
        }
    }
    names.into_iter().take(12).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_workloads_exclude_idle_shells_short_commands_and_unrelated_processes() {
        let processes = vec![
            (10, 1, 500, "zsh".into()),
            (11, 10, 40, "npm".into()),
            (12, 11, 35, "node".into()),
            (13, 10, 2, "git".into()),
            (14, 1, 200, "python".into()),
            (15, 10, 50, "sleep".into()),
        ];
        assert_eq!(descendant_workloads(10, &processes), vec!["node", "npm"]);
        assert!(descendant_workloads(14, &processes).is_empty());
    }
}
