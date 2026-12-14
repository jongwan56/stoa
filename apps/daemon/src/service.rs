use std::{path::Path, process::Command};

use crate::{
    config::{DaemonConfig, Paths},
    error::{DaemonError, DaemonResult},
    files::atomic_write,
};

#[cfg(target_os = "windows")]
use crate::files::install_windows_gui_copy;

#[cfg(not(target_os = "windows"))]
const OPEN_FILE_LIMIT: u64 = 4096;

#[cfg(target_os = "linux")]
const SERVICE_NAME: &str = "stoa-daemon";
#[cfg(target_os = "linux")]
const AGENT_SERVICE_NAME: &str = "stoa-agent-host";
#[cfg(target_os = "linux")]
const TERMINAL_SERVICE_NAME: &str = "stoa-terminal-host";

pub fn install(paths: &Paths) -> DaemonResult<()> {
    platform::install(paths)
}

/// Fails, saying why, when this session's service manager cannot run the user's services, before
/// an install asks the Server for anything.
pub fn preflight() -> DaemonResult<()> {
    platform::preflight()
}

#[cfg(target_os = "macos")]
pub(crate) use platform::refresh_macos_registration;

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct RegisteredHostServices {
    pub agent: bool,
    pub terminal: bool,
}

pub fn start_registered_hosts() -> DaemonResult<RegisteredHostServices> {
    platform::start_registered_hosts()
}

pub fn validate_host_supervision() -> DaemonResult<()> {
    platform::validate_host_supervision()
}

pub fn prepare_binary_replace() -> DaemonResult<()> {
    platform::prepare_binary_replace()
}

pub fn status() -> DaemonResult<String> {
    platform::status()
}

pub fn restart() -> DaemonResult<()> {
    platform::restart()
}

pub fn restart_hosts() -> DaemonResult<()> {
    platform::restart_hosts()
}

/// Restarts only the first Agent Host slot, on the binary it now holds, ending the agent
/// processes it owns.
pub fn restart_agent_host() -> DaemonResult<()> {
    platform::restart_agent_host()
}

/// Restarts only the Terminal Host, ending its active shells while leaving Agent Hosts running.
pub fn restart_terminal_host() -> DaemonResult<()> {
    platform::restart_terminal_host()
}

/// Registers and (re)starts Agent Host slot `slot` beyond the first.
pub fn install_agent_host_slot(paths: &Paths, slot: usize) -> DaemonResult<()> {
    platform::install_agent_host_slot(paths, slot)
}

pub fn agent_host_slot_registered(slot: usize) -> bool {
    platform::agent_host_slot_registered(slot)
}

/// Stops Agent Host slot `slot` beyond the first and removes its registration.
pub fn remove_agent_host_slot(slot: usize) -> DaemonResult<()> {
    platform::remove_agent_host_slot(slot)
}

/// The file in the config directory where a Windows Daemon keeps the definition of Agent Host slot
/// `slot`'s Task, beside the other Tasks'.
#[cfg(target_os = "windows")]
pub(crate) fn agent_slot_task_file_name(slot: usize) -> String {
    format!("{}-task.xml", crate::config::agent_slot_dir_name(slot))
}

pub fn uninstall() -> DaemonResult<()> {
    platform::uninstall()
}

fn run(command: &mut Command, action: &str) -> DaemonResult<String> {
    let output = command.output()?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        return Err(DaemonError::installation(format!(
            "{action} failed{}",
            if stderr.is_empty() {
                String::new()
            } else {
                format!(": {stderr}")
            }
        )));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

/// Whether `name<TAB>state` lines of Task Scheduler tasks show `task` as running.
#[cfg(any(target_os = "windows", test))]
fn scheduled_task_running(states: &str, task: &str) -> bool {
    states
        .lines()
        .any(|line| line.trim_end_matches('\r').split_once('\t') == Some((task, "Running")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_running_host_task_counts_as_supervised() {
        let states = "Stoa Daemon\tRunning\r\nStoa ACP Agent Host\tReady\r\nStoa ACP Agent Host Copy\tRunning\r\nStoa Terminal Host\tRunning";
        assert!(scheduled_task_running(states, "Stoa Terminal Host"));
        // Registered but not running: a Daemon restart could race an orphan Host.
        assert!(!scheduled_task_running(states, "Stoa ACP Agent Host"));
        assert!(!scheduled_task_running("", "Stoa Terminal Host"));
    }
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn xml(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

#[cfg(target_os = "linux")]
mod platform {
    use directories::BaseDirs;

    use super::*;

    fn unit_path() -> DaemonResult<std::path::PathBuf> {
        let base = BaseDirs::new()
            .ok_or_else(|| DaemonError::configuration("user directories are unavailable"))?;
        Ok(base.config_dir().join("systemd/user/stoa-daemon.service"))
    }

    fn agent_unit_path() -> DaemonResult<std::path::PathBuf> {
        let base = BaseDirs::new()
            .ok_or_else(|| DaemonError::configuration("user directories are unavailable"))?;
        Ok(base
            .config_dir()
            .join("systemd/user/stoa-agent-host.service"))
    }

    /// The systemd unit of Agent Host slot `slot` beyond the first.
    fn slot_service_name(slot: usize) -> String {
        format!("stoa-{}", crate::config::agent_slot_dir_name(slot))
    }

    fn slot_unit_path(slot: usize) -> DaemonResult<std::path::PathBuf> {
        let base = BaseDirs::new()
            .ok_or_else(|| DaemonError::configuration("user directories are unavailable"))?;
        Ok(base
            .config_dir()
            .join(format!("systemd/user/{}.service", slot_service_name(slot))))
    }

    pub fn install_agent_host_slot(paths: &Paths, slot: usize) -> DaemonResult<()> {
        let daemon_id = DaemonConfig::load(&paths.config_file)?.daemon_id;
        let unit = slot_unit_path(slot)?;
        if let Some(parent) = unit.parent() {
            std::fs::create_dir_all(parent)?;
        }
        atomic_write(
            &unit,
            render_agent_unit(
                &paths.agent_slot_binary(slot),
                &paths.state_dir,
                Some(&paths.agent_slot_endpoint(slot)),
                &daemon_id.to_string(),
            )
            .as_bytes(),
            false,
        )?;
        run(
            crate::process::command("systemctl").args(["--user", "daemon-reload"]),
            "systemd reload",
        )?;
        let name = slot_service_name(slot);
        run(
            crate::process::command("systemctl").args(["--user", "enable", &name]),
            "Agent Host slot enable",
        )?;
        restart_agent_host_slot(slot)
    }

    pub fn agent_host_slot_registered(slot: usize) -> bool {
        slot_unit_path(slot).is_ok_and(|unit| unit.is_file())
    }

    fn restart_agent_host_slot(slot: usize) -> DaemonResult<()> {
        let name = slot_service_name(slot);
        run(
            crate::process::command("systemctl").args(["--user", "restart", &name]),
            "Agent Host slot restart",
        )?;
        Ok(())
    }

    pub fn remove_agent_host_slot(slot: usize) -> DaemonResult<()> {
        let name = slot_service_name(slot);
        let _ = run(
            crate::process::command("systemctl").args(["--user", "disable", "--now", &name]),
            "Agent Host slot disable",
        );
        let unit = slot_unit_path(slot)?;
        if unit.exists() {
            std::fs::remove_file(unit)?;
        }
        run(
            crate::process::command("systemctl").args(["--user", "daemon-reload"]),
            "systemd reload",
        )?;
        Ok(())
    }

    fn terminal_unit_path() -> DaemonResult<std::path::PathBuf> {
        let base = BaseDirs::new()
            .ok_or_else(|| DaemonError::configuration("user directories are unavailable"))?;
        Ok(base
            .config_dir()
            .join("systemd/user/stoa-terminal-host.service"))
    }

    pub fn install(paths: &Paths) -> DaemonResult<()> {
        run(
            crate::process::command("systemctl").args(["--user", "--version"]),
            "systemd user manager detection",
        )?;
        let unit = render_unit(&paths.binary, &paths.config_file);
        atomic_write(&unit_path()?, unit.as_bytes(), false)?;
        atomic_write(
            &terminal_unit_path()?,
            render_terminal_unit(
                &paths.terminal_binary,
                &paths.state_dir,
                &DaemonConfig::load(&paths.config_file)?
                    .daemon_id
                    .to_string(),
            )
            .as_bytes(),
            false,
        )?;
        atomic_write(
            &agent_unit_path()?,
            render_agent_unit(
                &paths.agent_binary,
                &paths.state_dir,
                None,
                &DaemonConfig::load(&paths.config_file)?
                    .daemon_id
                    .to_string(),
            )
            .as_bytes(),
            false,
        )?;
        run(
            crate::process::command("systemctl").args(["--user", "daemon-reload"]),
            "systemd reload",
        )?;
        run(
            crate::process::command("systemctl").args([
                "--user",
                "enable",
                AGENT_SERVICE_NAME,
                TERMINAL_SERVICE_NAME,
                SERVICE_NAME,
            ]),
            "systemd enable",
        )?;
        run(
            crate::process::command("systemctl").args(["--user", "start", AGENT_SERVICE_NAME]),
            "Agent Host start",
        )?;
        run(
            crate::process::command("systemctl").args(["--user", "start", TERMINAL_SERVICE_NAME]),
            "Terminal Host start",
        )?;
        restart()?;
        if let Some(user) = crate::env::unix_user()
            && let Err(error) = run(
                crate::process::command("loginctl").args(["enable-linger", &user]),
                "systemd linger",
            )
        {
            eprintln!("Warning: {error}. The daemon may only run while you are logged in.");
        }
        Ok(())
    }

    pub fn start_registered_hosts() -> DaemonResult<RegisteredHostServices> {
        let agent = agent_unit_path()?.is_file();
        let terminal = terminal_unit_path()?.is_file();
        let slots = (1..crate::config::AGENT_HOST_SLOTS)
            .filter(|slot| agent_host_slot_registered(*slot))
            .map(slot_service_name)
            .collect::<Vec<_>>();
        let services = [
            (agent, AGENT_SERVICE_NAME, "Agent Host start"),
            (terminal, TERMINAL_SERVICE_NAME, "Terminal Host start"),
        ]
        .into_iter()
        .chain(
            slots
                .iter()
                .map(|name| (true, name.as_str(), "Agent Host slot start")),
        );
        for (registered, service, action) in services {
            if registered {
                run(
                    crate::process::command("systemctl").args(["--user", "start", service]),
                    action,
                )?;
            }
        }
        Ok(RegisteredHostServices { agent, terminal })
    }

    pub fn validate_host_supervision() -> DaemonResult<()> {
        for (service, name) in [
            (AGENT_SERVICE_NAME, "Agent Host"),
            (TERMINAL_SERVICE_NAME, "Terminal Host"),
        ] {
            run(
                crate::process::command("systemctl").args(["--user", "is-active", service]),
                &format!("{name} supervision check"),
            )?;
        }
        Ok(())
    }

    pub fn prepare_binary_replace() -> DaemonResult<()> {
        Ok(())
    }

    pub fn status() -> DaemonResult<String> {
        run(
            crate::process::command("systemctl").args(["--user", "is-active", SERVICE_NAME]),
            "systemd status",
        )
    }

    pub fn restart() -> DaemonResult<()> {
        run(
            crate::process::command("systemctl").args(["--user", "restart", SERVICE_NAME]),
            "systemd restart",
        )?;
        Ok(())
    }

    pub fn restart_hosts() -> DaemonResult<()> {
        run(
            crate::process::command("systemctl").args([
                "--user",
                "restart",
                AGENT_SERVICE_NAME,
                TERMINAL_SERVICE_NAME,
            ]),
            "Agent and Terminal Host restart",
        )?;
        for slot in
            (1..crate::config::AGENT_HOST_SLOTS).filter(|slot| agent_host_slot_registered(*slot))
        {
            restart_agent_host_slot(slot)?;
        }
        Ok(())
    }

    pub fn restart_agent_host() -> DaemonResult<()> {
        run(
            crate::process::command("systemctl").args(["--user", "restart", AGENT_SERVICE_NAME]),
            "Agent Host restart",
        )?;
        Ok(())
    }

    pub fn restart_terminal_host() -> DaemonResult<()> {
        run(
            crate::process::command("systemctl").args(["--user", "restart", TERMINAL_SERVICE_NAME]),
            "Terminal Host restart",
        )?;
        Ok(())
    }

    pub fn preflight() -> DaemonResult<()> {
        run(
            crate::process::command("systemctl").args(["--user", "show-environment"]),
            "systemd user manager",
        )
        .map(|_| ())
        .map_err(|error| {
            DaemonError::installation(format!(
                "this session has no systemd user manager to run Stoa's services ({error}). Install from a login session of this user, or enable lingering with `loginctl enable-linger`."
            ))
        })
    }

    pub fn uninstall() -> DaemonResult<()> {
        let units = [SERVICE_NAME, AGENT_SERVICE_NAME, TERMINAL_SERVICE_NAME]
            .into_iter()
            .map(str::to_owned)
            .chain(
                (1..crate::config::AGENT_HOST_SLOTS)
                    .filter(|slot| agent_host_slot_registered(*slot))
                    .map(slot_service_name),
            )
            .collect::<Vec<_>>();
        for unit in &units {
            let stopped = run(
                crate::process::command("systemctl").args(["--user", "disable", "--now", unit]),
                "systemd disable",
            );
            // `is-active` succeeds only for a unit that still runs.
            if run(
                crate::process::command("systemctl").args(["--user", "is-active", unit]),
                "systemd status",
            )
            .is_ok()
            {
                return Err(DaemonError::installation(format!(
                    "{unit} is still running after `systemctl --user disable --now {unit}`{}",
                    stopped
                        .err()
                        .map(|error| format!(": {error}"))
                        .unwrap_or_default()
                )));
            }
        }
        let slots = (1..crate::config::AGENT_HOST_SLOTS)
            .map(slot_unit_path)
            .collect::<DaemonResult<Vec<_>>>()?;
        for path in [unit_path()?, agent_unit_path()?, terminal_unit_path()?]
            .into_iter()
            .chain(slots)
        {
            if path.exists() {
                std::fs::remove_file(path)?;
            }
        }
        run(
            crate::process::command("systemctl").args(["--user", "daemon-reload"]),
            "systemd reload",
        )?;
        Ok(())
    }

    fn render_unit(binary: &Path, config: &Path) -> String {
        format!(
            "[Unit]\nDescription=Stoa host daemon\nAfter=network-online.target stoa-agent-host.service stoa-terminal-host.service\nWants=network-online.target stoa-agent-host.service stoa-terminal-host.service\n\n[Service]\nType=simple\nExecStart=\"{}\" daemon run --config \"{}\"\nLimitNOFILE={OPEN_FILE_LIMIT}\nRestart=on-failure\nRestartSec=3\nTimeoutStopSec=15\n\n[Install]\nWantedBy=default.target\n",
            systemd_path(binary),
            systemd_path(config)
        )
    }

    fn render_terminal_unit(binary: &Path, state_dir: &Path, daemon_id: &str) -> String {
        format!(
            "[Unit]\nDescription=Stoa Terminal Host\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nType=simple\nExecStart=\"{}\" terminal-host run --state-dir \"{}\" --daemon-id {}\nLimitNOFILE={OPEN_FILE_LIMIT}\nRestart=on-failure\nRestartSec=3\nTimeoutStopSec=15\n\n[Install]\nWantedBy=default.target\n",
            systemd_path(binary),
            systemd_path(state_dir),
            daemon_id,
        )
    }

    fn render_agent_unit(
        binary: &Path,
        state_dir: &Path,
        endpoint_dir: Option<&Path>,
        daemon_id: &str,
    ) -> String {
        let endpoint = endpoint_dir
            .map(|dir| format!(" --endpoint-dir \"{}\"", systemd_path(dir)))
            .unwrap_or_default();
        format!(
            "[Unit]\nDescription=Stoa ACP Agent Host\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nType=simple\nExecStart=\"{}\" agent-host run --state-dir \"{}\"{endpoint} --daemon-id {}\nLimitNOFILE={OPEN_FILE_LIMIT}\nRestart=on-failure\nRestartSec=3\nTimeoutStopSec=15\n\n[Install]\nWantedBy=default.target\n",
            systemd_path(binary),
            systemd_path(state_dir),
            daemon_id,
        )
    }

    fn systemd_path(path: &Path) -> String {
        path.to_string_lossy()
            .replace('\\', "\\\\")
            .replace('"', "\\\"")
            .replace('%', "%%")
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn unit_uses_absolute_paths_without_credentials() {
            let unit = render_unit(Path::new("/opt/Stoa Bin/stoa"), Path::new("/tmp/cfg.json"));
            assert!(unit.contains("ExecStart=\"/opt/Stoa Bin/stoa\" daemon run"));
            assert!(!unit.contains("credential"));
            assert!(unit.contains("Restart=on-failure"));
            assert!(unit.contains("stoa-agent-host.service"));
            assert!(unit.contains("stoa-terminal-host.service"));
            assert!(unit.contains("LimitNOFILE=4096"));
            let terminal = render_terminal_unit(
                Path::new("/opt/Stoa Bin/terminal"),
                Path::new("/tmp/state"),
                "019c0000-0000-7000-8000-000000000000",
            );
            assert!(terminal.contains("terminal-host run"));
            assert!(terminal.contains("LimitNOFILE=4096"));
            let agent = render_agent_unit(
                Path::new("/opt/Stoa Bin/agent"),
                Path::new("/tmp/state"),
                None,
                "019c0000-0000-7000-8000-000000000000",
            );
            assert!(agent.contains("agent-host run"));
            assert!(!agent.contains("--endpoint-dir"));
            // The slot beside the first listens in a directory of its own.
            assert_eq!(slot_service_name(1), "stoa-agent-host-secondary");
            assert_eq!(slot_service_name(2), "stoa-agent-host-2");
            let secondary = render_agent_unit(
                Path::new("/tmp/state/agent-host-secondary/stoa-agent-host"),
                Path::new("/tmp/state"),
                Some(Path::new("/tmp/state/agent-host-secondary")),
                "019c0000-0000-7000-8000-000000000000",
            );
            assert!(secondary.contains(
                "agent-host run --state-dir \"/tmp/state\" --endpoint-dir \"/tmp/state/agent-host-secondary\""
            ));
            assert!(agent.contains("LimitNOFILE=4096"));
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use core_foundation::{
        base::TCFType,
        url::{CFURL, CFURLRef},
    };
    use directories::BaseDirs;

    use super::*;
    use crate::files::HOST_IDENTIFIER;

    const LAUNCHCTL_RETRY_ATTEMPTS: usize = 50;
    const LAUNCHCTL_RETRY_DELAY: std::time::Duration = std::time::Duration::from_millis(100);

    const LABEL: &str = concat!(stoa_distribution::app_id!(), ".daemon");
    const AGENT_LABEL: &str = concat!(stoa_distribution::app_id!(), ".agent-host");
    const TERMINAL_LABEL: &str = concat!(stoa_distribution::app_id!(), ".terminal-host");

    #[link(name = "CoreServices", kind = "framework")]
    unsafe extern "C" {
        fn LSRegisterURL(url: CFURLRef, update: u8) -> i32;
    }

    /// Launch Services must know the app named by the jobs' AssociatedBundleIdentifiers. The
    /// bundle lives in Application Support, which Launch Services does not scan for apps.
    fn register_daemon_app(paths: &Paths) {
        let bundle = paths.daemon_bundle();
        let Some(url) = CFURL::from_path(&bundle, true) else {
            tracing::warn!(target: "stoa_local::process", path = %bundle.display(), "Could not make a file URL for Stoa Daemon");
            return;
        };
        // SAFETY: url owns a valid CFURLRef throughout the synchronous call.
        let status = unsafe { LSRegisterURL(url.as_concrete_TypeRef(), 1) };
        if status != 0 {
            tracing::warn!(target: "stoa_local::process", status, path = %bundle.display(), "Could not register Stoa Daemon with Launch Services");
        }
    }

    fn plist_path() -> DaemonResult<std::path::PathBuf> {
        let base = BaseDirs::new()
            .ok_or_else(|| DaemonError::configuration("user directories are unavailable"))?;
        Ok(base
            .home_dir()
            .join(format!("Library/LaunchAgents/{LABEL}.plist")))
    }

    fn agent_plist_path() -> DaemonResult<std::path::PathBuf> {
        let base = BaseDirs::new()
            .ok_or_else(|| DaemonError::configuration("user directories are unavailable"))?;
        Ok(base
            .home_dir()
            .join(format!("Library/LaunchAgents/{AGENT_LABEL}.plist")))
    }

    fn terminal_plist_path() -> DaemonResult<std::path::PathBuf> {
        let base = BaseDirs::new()
            .ok_or_else(|| DaemonError::configuration("user directories are unavailable"))?;
        Ok(base
            .home_dir()
            .join(format!("Library/LaunchAgents/{TERMINAL_LABEL}.plist")))
    }

    /// The launchd label of Agent Host slot `slot` beyond the first.
    fn slot_label(slot: usize) -> String {
        format!(
            "{}.{}",
            stoa_distribution::APP_ID,
            crate::config::agent_slot_dir_name(slot)
        )
    }

    fn slot_plist_path(slot: usize) -> DaemonResult<std::path::PathBuf> {
        let base = BaseDirs::new()
            .ok_or_else(|| DaemonError::configuration("user directories are unavailable"))?;
        Ok(base
            .home_dir()
            .join(format!("Library/LaunchAgents/{}.plist", slot_label(slot))))
    }

    /// Writes the job of Agent Host slot `slot`, the first one too, for the executable in the
    /// slot's bundle, and (re)starts the slot there.
    pub fn install_agent_host_slot(paths: &Paths, slot: usize) -> DaemonResult<()> {
        let daemon_id = DaemonConfig::load(&paths.config_file)?.daemon_id;
        let (label, plist) = if slot == 0 {
            (AGENT_LABEL.to_owned(), agent_plist_path()?)
        } else {
            (slot_label(slot), slot_plist_path(slot)?)
        };
        let program = paths.agent_slot_binary(slot);
        write_agent_plist(
            paths,
            &plist,
            slot,
            &label,
            &program,
            &daemon_id.to_string(),
        )?;
        restart_host(&label, &plist, Some(&program), "Agent Host slot")
    }

    fn write_agent_plist(
        paths: &Paths,
        plist: &Path,
        slot: usize,
        label: &str,
        program: &Path,
        daemon_id: &str,
    ) -> DaemonResult<()> {
        let endpoint = (slot > 0).then(|| paths.agent_slot_endpoint(slot));
        write_launch_plist(
            plist,
            render_agent_plist(
                label,
                program,
                &paths.state_dir,
                endpoint.as_deref(),
                daemon_id,
            ),
        )
    }

    pub fn agent_host_slot_registered(slot: usize) -> bool {
        slot_plist_path(slot).is_ok_and(|plist| plist.is_file())
    }

    pub fn remove_agent_host_slot(slot: usize) -> DaemonResult<()> {
        let target = format!("{}/{}", domain()?, slot_label(slot));
        let _ = run(
            crate::process::command("launchctl").args(["bootout", &target]),
            "Agent Host slot stop",
        );
        let plist = slot_plist_path(slot)?;
        if plist.exists() {
            std::fs::remove_file(plist)?;
        }
        Ok(())
    }

    fn domain() -> DaemonResult<String> {
        let uid = run(
            crate::process::command("id").arg("-u"),
            "current user lookup",
        )?;
        Ok(format!("gui/{uid}"))
    }

    /// Writes every job's property list for the bundle each Host runs and replaces the Daemon's
    /// job. A Host job launchd already holds is left alone: a property list rewritten on disk
    /// changes nothing launchd has loaded, not even when it restarts the job, until the job is next
    /// bootstrapped, at login or an explicit restart of every Host.
    pub fn install(paths: &Paths) -> DaemonResult<()> {
        let daemon_id = DaemonConfig::load(&paths.config_file)?.daemon_id;
        register_daemon_app(paths);
        write_launch_agents(paths, &daemon_id.to_string())?;
        let domain = domain()?;
        let terminal_target = format!("{domain}/{TERMINAL_LABEL}");
        let terminal = run(
            crate::process::command("launchctl").args(["print", &terminal_target]),
            "Terminal Host status",
        );
        if terminal.is_err() {
            run(
                crate::process::command("launchctl")
                    .arg("bootstrap")
                    .arg(&domain)
                    .arg(terminal_plist_path()?),
                "Terminal Host bootstrap",
            )?;
            run(
                crate::process::command("launchctl").args(["kickstart", &terminal_target]),
                "Terminal Host start",
            )?;
        }
        let agent_target = format!("{domain}/{AGENT_LABEL}");
        if run(
            crate::process::command("launchctl").args(["print", &agent_target]),
            "Agent Host status",
        )
        .is_err()
        {
            run(
                crate::process::command("launchctl")
                    .arg("bootstrap")
                    .arg(&domain)
                    .arg(agent_plist_path()?),
                "Agent Host bootstrap",
            )?;
            run(
                crate::process::command("launchctl").args(["kickstart", &agent_target]),
                "Agent Host start",
            )?;
        }
        let target = format!("{domain}/{LABEL}");
        let _ = run(
            crate::process::command("launchctl").args(["bootout", &target]),
            "launchd replacement",
        );
        let plist = plist_path()?;
        retry_launchctl(|| {
            run(
                crate::process::command("launchctl")
                    .arg("bootstrap")
                    .arg(&domain)
                    .arg(&plist),
                "launchd bootstrap",
            )
        })?;
        // RunAtLoad starts the new job. A forced kickstart here can kill that first process
        // and make launchd throttle its next start.
        Ok(())
    }

    /// The old updater writes its own metadata before starting this Daemon. Refresh the saved
    /// registrations here, leaving every job launchd already holds running as it is.
    pub(crate) fn refresh_macos_registration(paths: &Paths, daemon_id: &str) -> DaemonResult<()> {
        let program = paths.bundled_daemon_binary();
        if !std::env::current_exe().is_ok_and(|running| running == program)
            || !plist_path()?.is_file()
        {
            return Ok(());
        }
        crate::host_bundle::ensure_daemon_presentation(paths)?;
        register_daemon_app(paths);
        crate::host_bundle::ensure_terminal_host(paths, &paths.binary, false)?;
        write_launch_agents(paths, daemon_id)
    }

    fn write_launch_agents(paths: &Paths, daemon_id: &str) -> DaemonResult<()> {
        write_launch_plist(
            &plist_path()?,
            render_plist(&paths.daemon_program(), &paths.config_file),
        )?;
        write_terminal_plist(paths, daemon_id)?;
        write_agent_plist(
            paths,
            &agent_plist_path()?,
            0,
            AGENT_LABEL,
            &paths.agent_binary,
            daemon_id,
        )?;
        for slot in
            (1..crate::config::AGENT_HOST_SLOTS).filter(|slot| agent_host_slot_registered(*slot))
        {
            write_agent_plist(
                paths,
                &slot_plist_path(slot)?,
                slot,
                &slot_label(slot),
                &paths.agent_slot_binary(slot),
                daemon_id,
            )?;
        }
        Ok(())
    }

    pub fn start_registered_hosts() -> DaemonResult<RegisteredHostServices> {
        for slot in
            (1..crate::config::AGENT_HOST_SLOTS).filter(|slot| agent_host_slot_registered(*slot))
        {
            start_registered_host(&slot_label(slot), "Agent Host slot")?;
        }
        Ok(RegisteredHostServices {
            agent: start_registered_host(AGENT_LABEL, "Agent Host")?,
            terminal: start_registered_host(TERMINAL_LABEL, "Terminal Host")?,
        })
    }

    fn start_registered_host(label: &str, name: &str) -> DaemonResult<bool> {
        let target = format!("{}/{label}", domain()?);
        let status = match run(
            crate::process::command("launchctl").args(["print", &target]),
            &format!("{name} status"),
        ) {
            Ok(status) => status,
            Err(_) => return Ok(false),
        };
        if !launchd_service_running(&status) {
            run(
                crate::process::command("launchctl").args(["kickstart", &target]),
                &format!("{name} start"),
            )?;
        }
        Ok(true)
    }

    pub fn validate_host_supervision() -> DaemonResult<()> {
        for (label, name) in [
            (AGENT_LABEL, "Agent Host"),
            (TERMINAL_LABEL, "Terminal Host"),
        ] {
            let target = format!("{}/{label}", domain()?);
            let status = run(
                crate::process::command("launchctl").args(["print", &target]),
                &format!("{name} supervision check"),
            )?;
            if !launchd_service_running(&status) {
                return Err(DaemonError::installation(format!(
                    "{name} is not running under launchd; refusing to restart the Daemon because Host sessions could be lost"
                )));
            }
        }
        Ok(())
    }

    fn launchd_service_running(status: &str) -> bool {
        status
            .lines()
            .any(|line| line.trim_start().starts_with("pid = "))
    }

    fn retry_launchctl(mut action: impl FnMut() -> DaemonResult<String>) -> DaemonResult<String> {
        let mut last_error = None;
        for attempt in 0..LAUNCHCTL_RETRY_ATTEMPTS {
            match action() {
                Ok(value) => return Ok(value),
                Err(error) => {
                    last_error = Some(error);
                    if attempt + 1 < LAUNCHCTL_RETRY_ATTEMPTS {
                        std::thread::sleep(LAUNCHCTL_RETRY_DELAY);
                    }
                }
            }
        }
        Err(last_error.expect("launchctl retry always makes at least one attempt"))
    }

    pub fn prepare_binary_replace() -> DaemonResult<()> {
        Ok(())
    }

    pub fn status() -> DaemonResult<String> {
        let target = format!("{}/{LABEL}", domain()?);
        run(
            crate::process::command("launchctl").args(["print", &target]),
            "launchd status",
        )
    }

    pub fn restart() -> DaemonResult<()> {
        let target = format!("{}/{LABEL}", domain()?);
        run(
            crate::process::command("launchctl").args(["kickstart", "-k", &target]),
            "launchd restart",
        )?;
        Ok(())
    }

    /// Restarts every Host, the Terminal Host from its bundle.
    pub fn restart_hosts() -> DaemonResult<()> {
        let paths = Paths::discover()?;
        install_agent_host_slot(&paths, 0)?;
        for slot in
            (1..crate::config::AGENT_HOST_SLOTS).filter(|slot| agent_host_slot_registered(*slot))
        {
            install_agent_host_slot(&paths, slot)?;
        }
        restart_terminal_host()
    }

    /// Restarts only the Terminal Host from its bundle, leaving Agent Host slots running.
    pub fn restart_terminal_host() -> DaemonResult<()> {
        let paths = Paths::discover()?;
        let daemon_id = DaemonConfig::load(&paths.config_file)?.daemon_id;
        write_terminal_plist(&paths, &daemon_id.to_string())?;
        restart_host(
            TERMINAL_LABEL,
            &terminal_plist_path()?,
            Some(&paths.terminal_binary),
            "Terminal Host",
        )
    }

    fn write_terminal_plist(paths: &Paths, daemon_id: &str) -> DaemonResult<()> {
        write_launch_plist(
            &terminal_plist_path()?,
            render_terminal_plist(&paths.terminal_binary, &paths.state_dir, daemon_id),
        )
    }

    fn write_launch_plist(path: &Path, contents: String) -> DaemonResult<()> {
        if std::fs::read(path).is_ok_and(|previous| previous == contents.as_bytes()) {
            return Ok(());
        }
        atomic_write(path, contents.as_bytes(), false)
    }

    pub fn restart_agent_host() -> DaemonResult<()> {
        install_agent_host_slot(&Paths::discover()?, 0)
    }

    /// (Re)starts a Host's job. When launchd holds the job for another program than `program`,
    /// which its property list now names, the job is replaced, so the Host starts from that one.
    fn restart_host(
        label: &str,
        plist: &Path,
        program: Option<&Path>,
        name: &str,
    ) -> DaemonResult<()> {
        let domain = domain()?;
        let target = format!("{domain}/{label}");
        let loaded = run(
            crate::process::command("launchctl").args(["print", &target]),
            &format!("{name} status"),
        );
        let bootstrap = || {
            run(
                crate::process::command("launchctl")
                    .arg("bootstrap")
                    .arg(&domain)
                    .arg(plist),
                &format!("{name} bootstrap"),
            )
        };
        match (&loaded, program) {
            (Ok(status), Some(program))
                if loaded_program(status) != Some(program.to_string_lossy().as_ref()) =>
            {
                let _ = run(
                    crate::process::command("launchctl").args(["bootout", &target]),
                    &format!("{name} stop"),
                );
                retry_launchctl(bootstrap)?;
            }
            (Ok(_), _) => {}
            (Err(_), _) => {
                bootstrap()?;
            }
        }
        run(
            crate::process::command("launchctl").args(["kickstart", "-k", &target]),
            &format!("{name} restart"),
        )?;
        Ok(())
    }

    /// The program of a job as `launchctl print` describes it.
    fn loaded_program(status: &str) -> Option<&str> {
        status
            .lines()
            .find_map(|line| line.trim_start().strip_prefix("program = "))
            .map(str::trim_end)
    }

    pub fn preflight() -> DaemonResult<()> {
        let domain = domain()?;
        run(
            crate::process::command("launchctl").args(["print", &domain]),
            "launchd session",
        )
        .map(|_| ())
        .map_err(|_| {
            DaemonError::installation(format!(
                "macOS has no login session for this user ({domain}), so launchd cannot run Stoa's services. Log in to this Mac's desktop as this user, then install again."
            ))
        })
    }

    /// Boots every job out and fails unless launchd no longer holds it: a job left running would
    /// keep the Host connected after an uninstall that said it was removed.
    pub fn uninstall() -> DaemonResult<()> {
        let domain = domain()?;
        let labels = [
            LABEL.to_owned(),
            AGENT_LABEL.to_owned(),
            TERMINAL_LABEL.to_owned(),
        ]
        .into_iter()
        .chain((1..crate::config::AGENT_HOST_SLOTS).map(slot_label));
        for label in labels {
            let target = format!("{domain}/{label}");
            let bootout = run(
                crate::process::command("launchctl").args(["bootout", &target]),
                "launchd stop",
            );
            let held = || {
                run(
                    crate::process::command("launchctl").args(["print", &target]),
                    "launchd status",
                )
                .is_ok()
            };
            let mut attempts = 0;
            while held() {
                attempts += 1;
                if attempts == LAUNCHCTL_RETRY_ATTEMPTS {
                    return Err(DaemonError::installation(format!(
                        "launchd still runs {label} after `launchctl bootout {target}`{}",
                        bootout
                            .err()
                            .map(|error| format!(": {error}"))
                            .unwrap_or_default()
                    )));
                }
                std::thread::sleep(LAUNCHCTL_RETRY_DELAY);
            }
        }
        let slots = (1..crate::config::AGENT_HOST_SLOTS)
            .map(slot_plist_path)
            .collect::<DaemonResult<Vec<_>>>()?;
        for path in [plist_path()?, agent_plist_path()?, terminal_plist_path()?]
            .into_iter()
            .chain(slots)
        {
            if path.exists() {
                std::fs::remove_file(path)?;
            }
        }
        Ok(())
    }

    fn render_plist(binary: &Path, config: &Path) -> String {
        format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\"><dict><key>AssociatedBundleIdentifiers</key><array><string>{HOST_IDENTIFIER}</string></array><key>Label</key><string>{LABEL}</string><key>ProgramArguments</key><array><string>{}</string><string>daemon</string><string>run</string><string>--config</string><string>{}</string></array><key>SoftResourceLimits</key><dict><key>NumberOfFiles</key><integer>{OPEN_FILE_LIMIT}</integer></dict><key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict></dict></plist>\n",
            xml(&binary.to_string_lossy()),
            xml(&config.to_string_lossy())
        )
    }

    fn render_terminal_plist(binary: &Path, state_dir: &Path, daemon_id: &str) -> String {
        format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\"><dict><key>AssociatedBundleIdentifiers</key><array><string>{HOST_IDENTIFIER}</string></array><key>Label</key><string>{TERMINAL_LABEL}</string><key>ProgramArguments</key><array><string>{}</string><string>terminal-host</string><string>run</string><string>--state-dir</string><string>{}</string><string>--daemon-id</string><string>{}</string></array><key>SoftResourceLimits</key><dict><key>NumberOfFiles</key><integer>{OPEN_FILE_LIMIT}</integer></dict><key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict></dict></plist>\n",
            xml(&binary.to_string_lossy()),
            xml(&state_dir.to_string_lossy()),
            xml(daemon_id),
        )
    }

    fn render_agent_plist(
        label: &str,
        binary: &Path,
        state_dir: &Path,
        endpoint_dir: Option<&Path>,
        daemon_id: &str,
    ) -> String {
        let endpoint = endpoint_dir
            .map(|dir| {
                format!(
                    "<string>--endpoint-dir</string><string>{}</string>",
                    xml(&dir.to_string_lossy())
                )
            })
            .unwrap_or_default();
        format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\"><dict><key>AssociatedBundleIdentifiers</key><array><string>{HOST_IDENTIFIER}</string></array><key>Label</key><string>{label}</string><key>ProgramArguments</key><array><string>{}</string><string>agent-host</string><string>run</string><string>--state-dir</string><string>{}</string>{endpoint}<string>--daemon-id</string><string>{}</string></array><key>SoftResourceLimits</key><dict><key>NumberOfFiles</key><integer>{OPEN_FILE_LIMIT}</integer></dict><key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict></dict></plist>\n",
            xml(&binary.to_string_lossy()),
            xml(&state_dir.to_string_lossy()),
            xml(daemon_id),
        )
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn launchctl_transition_retries_until_the_service_is_registered() {
            let mut attempts = 0;
            let result = retry_launchctl(|| {
                attempts += 1;
                if attempts < 3 {
                    Err(DaemonError::installation("launchd transition pending"))
                } else {
                    Ok("ready".into())
                }
            })
            .unwrap();
            assert_eq!(result, "ready");
            assert_eq!(attempts, 3);
        }

        #[test]
        fn launchd_status_requires_a_managed_pid() {
            assert!(launchd_service_running("state = running\n\tpid = 42\n"));
            assert!(!launchd_service_running(
                "state = exited\n\tlast exit code = 1\n"
            ));
        }

        #[test]
        fn plists_share_the_background_app_and_raise_the_open_file_limit() {
            let binary = Path::new("/opt/Stoa Bin/stoa");
            let state = Path::new("/tmp/state");
            let daemon_id = "019c0000-0000-7000-8000-000000000000";
            for plist in [
                render_plist(binary, Path::new("/tmp/config.json")),
                render_agent_plist(AGENT_LABEL, binary, state, None, daemon_id),
                render_agent_plist(
                    &slot_label(1),
                    binary,
                    state,
                    Some(&state.join("agent-host-secondary")),
                    daemon_id,
                ),
                render_terminal_plist(binary, state, daemon_id),
            ] {
                assert!(plist.contains(&format!(
                    "<key>AssociatedBundleIdentifiers</key><array><string>{HOST_IDENTIFIER}</string></array>"
                )));
                assert!(plist.contains("<key>SoftResourceLimits</key>"));
                assert!(plist.contains("<key>NumberOfFiles</key><integer>4096</integer>"));
            }
        }

        #[test]
        fn the_secondary_agent_host_listens_in_its_own_directory() {
            let plist = render_agent_plist(
                &slot_label(1),
                Path::new("/tmp/state/agent-host-secondary/stoa-agent-host"),
                Path::new("/tmp/state"),
                Some(Path::new("/tmp/state/agent-host-secondary")),
                "019c0000-0000-7000-8000-000000000000",
            );
            assert!(plist.contains(&format!("<string>{AGENT_LABEL}-secondary</string>")));
            assert_eq!(slot_label(3), format!("{AGENT_LABEL}-3"));
            assert!(plist.contains(
                "<string>--state-dir</string><string>/tmp/state</string><string>--endpoint-dir</string><string>/tmp/state/agent-host-secondary</string>"
            ));
            let primary = render_agent_plist(
                AGENT_LABEL,
                Path::new("/tmp/state/agent-host/stoa-agent-host"),
                Path::new("/tmp/state"),
                None,
                "019c0000-0000-7000-8000-000000000000",
            );
            assert!(!primary.contains("--endpoint-dir"));
        }

        /// Every slot's job runs the executable inside the slot's bundle and listens where the
        /// slot always has.
        #[test]
        fn each_slot_job_runs_its_bundle() {
            let paths = Paths::from_root(std::path::PathBuf::from("/tmp/Stoa Root")).unwrap();
            let daemon_id = "019c0000-0000-7000-8000-000000000000";
            for (slot, label, directory, endpoint) in [
                (0, AGENT_LABEL.to_owned(), "agent-host", None),
                (
                    1,
                    slot_label(1),
                    "agent-host-secondary",
                    Some("agent-host-secondary"),
                ),
                (2, slot_label(2), "agent-host-2", Some("agent-host-2")),
                (3, slot_label(3), "agent-host-3", Some("agent-host-3")),
            ] {
                let program = paths.agent_slot_binary(slot);
                assert_eq!(
                    program,
                    Path::new("/tmp/Stoa Root/state")
                        .join(directory)
                        .join("Stoa Daemon.app/Contents/MacOS/stoa-agent-host")
                );
                let endpoint = endpoint.map(|name| paths.state_dir.join(name));
                assert_eq!(
                    paths.agent_slot_endpoint(slot),
                    endpoint.clone().unwrap_or(paths.state_dir.clone())
                );
                let plist = render_agent_plist(
                    &label,
                    &program,
                    &paths.state_dir,
                    endpoint.as_deref(),
                    daemon_id,
                );
                let endpoint = endpoint
                    .map(|endpoint| {
                        format!(
                            "<string>--endpoint-dir</string><string>{}</string>",
                            endpoint.display()
                        )
                    })
                    .unwrap_or_default();
                assert!(plist.contains(&format!(
                    "<key>Label</key><string>{label}</string><key>ProgramArguments</key><array><string>/tmp/Stoa Root/state/{directory}/Stoa Daemon.app/Contents/MacOS/stoa-agent-host</string><string>agent-host</string><string>run</string><string>--state-dir</string><string>/tmp/Stoa Root/state</string>{endpoint}<string>--daemon-id</string>"
                )));
            }
        }

        #[test]
        fn a_loaded_job_names_its_program() {
            let status = "gui/501/com.example.stoa.agent-host-secondary = {\n\tactive count = 1\n\tpath = /Users/me/Library/LaunchAgents/com.example.stoa.agent-host-secondary.plist\n\tstate = running\n\n\tprogram = /Users/me/Library/Application Support/Stoa/state/agent-host-secondary/Stoa Daemon.app/Contents/MacOS/stoa-agent-host\n\targuments = {\n\t\t/Users/me/Library/Application Support/Stoa/state/agent-host-secondary/Stoa Daemon.app/Contents/MacOS/stoa-agent-host\n\t}\n";
            assert_eq!(
                loaded_program(status),
                Some(
                    "/Users/me/Library/Application Support/Stoa/state/agent-host-secondary/Stoa Daemon.app/Contents/MacOS/stoa-agent-host"
                )
            );
            assert_eq!(loaded_program("state = waiting\n"), None);
        }
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use directories::BaseDirs;

    use super::*;

    const TASK_NAME: &str = "Stoa Daemon";
    const AGENT_TASK_NAME: &str = "Stoa ACP Agent Host";
    const TERMINAL_TASK_NAME: &str = "Stoa Terminal Host";

    fn task_file() -> DaemonResult<std::path::PathBuf> {
        let base = BaseDirs::new()
            .ok_or_else(|| DaemonError::configuration("user directories are unavailable"))?;
        Ok(base.data_local_dir().join("Stoa/config/task.xml"))
    }

    fn agent_task_file() -> DaemonResult<std::path::PathBuf> {
        let base = BaseDirs::new()
            .ok_or_else(|| DaemonError::configuration("user directories are unavailable"))?;
        Ok(base.data_local_dir().join("Stoa/config/agent-task.xml"))
    }

    fn terminal_task_file() -> DaemonResult<std::path::PathBuf> {
        let base = BaseDirs::new()
            .ok_or_else(|| DaemonError::configuration("user directories are unavailable"))?;
        Ok(base.data_local_dir().join("Stoa/config/terminal-task.xml"))
    }

    /// The Task of Agent Host slot `slot` beyond the first.
    fn slot_task_name(slot: usize) -> String {
        if slot == 1 {
            format!("{AGENT_TASK_NAME} Secondary")
        } else {
            format!("{AGENT_TASK_NAME} {slot}")
        }
    }

    /// Where the definition of slot `slot`'s Task is kept, as the other Tasks' are.
    fn slot_task_file(slot: usize) -> DaemonResult<std::path::PathBuf> {
        let base = BaseDirs::new()
            .ok_or_else(|| DaemonError::configuration("user directories are unavailable"))?;
        Ok(base
            .data_local_dir()
            .join("Stoa/config")
            .join(super::agent_slot_task_file_name(slot)))
    }

    /// The registered Agent Host slots beyond the first, by Task name, with the binary each runs a
    /// copy of.
    fn registered_slots(paths: &Paths) -> Vec<(String, std::path::PathBuf)> {
        (1..crate::config::AGENT_HOST_SLOTS)
            .filter(|slot| agent_host_slot_registered(*slot))
            .map(|slot| (slot_task_name(slot), paths.agent_slot_binary(slot)))
            .collect()
    }

    fn service_binary(binary: &Path) -> DaemonResult<std::path::PathBuf> {
        let parent = binary
            .parent()
            .ok_or_else(|| DaemonError::installation("service binary has no parent directory"))?;
        let file_name = binary
            .file_name()
            .ok_or_else(|| DaemonError::installation("service binary has no file name"))?;
        Ok(parent.join("service").join(file_name))
    }

    pub fn install(paths: &Paths) -> DaemonResult<()> {
        let daemon_id = DaemonConfig::load(&paths.config_file)?.daemon_id;
        let daemon_binary = paths.state_dir.join("daemon-service/stoa.exe");
        let terminal_binary = service_binary(&paths.terminal_binary)?;
        let agent_binary = service_binary(&paths.agent_binary)?;
        // The installer has just ended the Daemon's Task, whose process may hold its copy for a
        // moment more.
        while_held(|| install_windows_gui_copy(&paths.binary, &daemon_binary))?;
        for (source, destination) in [
            (&paths.terminal_binary, &terminal_binary),
            (&paths.agent_binary, &agent_binary),
        ] {
            install_windows_gui_copy(source, destination)?;
        }
        let user = task_user();
        let user = user.as_deref();
        let terminal_xml = render_terminal_task(
            &terminal_binary,
            &paths.state_dir,
            &daemon_id.to_string(),
            user,
        );
        let agent_xml = render_agent_task(
            &agent_binary,
            &paths.state_dir,
            None,
            &daemon_id.to_string(),
            user,
        );
        atomic_write(&agent_task_file()?, &encode_task(&agent_xml), false)?;
        atomic_write(&terminal_task_file()?, &encode_task(&terminal_xml), false)?;
        run(
            crate::process::command("schtasks")
                .args(["/Create", "/TN", TERMINAL_TASK_NAME, "/XML"])
                .arg(terminal_task_file()?)
                .arg("/F"),
            "Terminal Host task registration",
        )?;
        let _ = run(
            crate::process::command("schtasks").args(["/Run", "/TN", TERMINAL_TASK_NAME]),
            "Terminal Host start",
        );
        run(
            crate::process::command("schtasks")
                .args(["/Create", "/TN", AGENT_TASK_NAME, "/XML"])
                .arg(agent_task_file()?)
                .arg("/F"),
            "Agent Host task registration",
        )?;
        let _ = run(
            crate::process::command("schtasks").args(["/Run", "/TN", AGENT_TASK_NAME]),
            "Agent Host start",
        );
        let xml = render_task(&daemon_binary, &paths.config_file, user);
        atomic_write(&task_file()?, &encode_task(&xml), false)?;
        run(
            crate::process::command("schtasks")
                .args(["/Create", "/TN", TASK_NAME, "/XML"])
                .arg(task_file()?)
                .arg("/F"),
            "Task Scheduler registration",
        )?;
        run(
            crate::process::command("schtasks").args(["/Run", "/TN", TASK_NAME]),
            "Task Scheduler start",
        )?;
        Ok(())
    }

    pub fn start_registered_hosts() -> DaemonResult<RegisteredHostServices> {
        for (task, _) in registered_slots(&Paths::discover()?) {
            start_registered_task(&task, "Agent Host slot")?;
        }
        let agent = start_registered_task(AGENT_TASK_NAME, "Agent Host")?;
        let terminal = start_registered_task(TERMINAL_TASK_NAME, "Terminal Host")?;
        Ok(RegisteredHostServices { agent, terminal })
    }

    fn start_registered_task(task: &str, name: &str) -> DaemonResult<bool> {
        if run(
            crate::process::command("schtasks").args(["/Query", "/TN", task, "/FO", "LIST"]),
            &format!("{name} task status"),
        )
        .is_err()
        {
            return Ok(false);
        }
        let _ = run(
            crate::process::command("schtasks").args(["/Run", "/TN", task]),
            &format!("{name} start"),
        );
        Ok(true)
    }

    /// `schtasks` localizes the status it prints, so the task states come from
    /// `Get-ScheduledTask`, whose state names are not localized. The command has no double
    /// quotes, which argument quoting would have to escape.
    pub fn validate_host_supervision() -> DaemonResult<()> {
        let states = run(
            crate::process::command("powershell.exe").args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Get-ScheduledTask -TaskPath '\\' | ForEach-Object { $_.TaskName + [char]9 + $_.State }",
            ]),
            "Host supervision check",
        )?;
        for (task, name) in [
            (AGENT_TASK_NAME, "Agent Host"),
            (TERMINAL_TASK_NAME, "Terminal Host"),
        ] {
            if !scheduled_task_running(&states, task) {
                return Err(DaemonError::installation(format!(
                    "{name} is not running under Task Scheduler; refusing to restart the Daemon because Host sessions could be lost"
                )));
            }
        }
        Ok(())
    }

    /// Task Scheduler runs the user's Tasks without a session check of its own.
    pub fn preflight() -> DaemonResult<()> {
        Ok(())
    }

    pub fn prepare_binary_replace() -> DaemonResult<()> {
        let _ = run(
            crate::process::command("schtasks").args(["/End", "/TN", TASK_NAME]),
            "Task Scheduler stop for update",
        );
        Ok(())
    }

    pub fn status() -> DaemonResult<String> {
        run(
            crate::process::command("schtasks").args(["/Query", "/TN", TASK_NAME, "/FO", "LIST"]),
            "Task Scheduler status",
        )
    }

    pub fn restart() -> DaemonResult<()> {
        let _ = run(
            crate::process::command("schtasks").args(["/End", "/TN", TASK_NAME]),
            "Task Scheduler stop",
        );
        run(
            crate::process::command("schtasks").args(["/Run", "/TN", TASK_NAME]),
            "Task Scheduler start",
        )?;
        Ok(())
    }

    pub fn restart_hosts() -> DaemonResult<()> {
        let paths = Paths::discover()?;
        restart_host_task(AGENT_TASK_NAME, &paths.agent_binary, "ACP Agent Host")?;
        for (task, binary) in registered_slots(&paths) {
            restart_host_task(&task, &binary, "Agent Host slot")?;
        }
        restart_host_task(TERMINAL_TASK_NAME, &paths.terminal_binary, "Terminal Host")
    }

    /// Each task runs a GUI copy of its Host binary, which Windows keeps locked while it runs:
    /// the copy takes the refreshed binary between stopping and starting the task.
    fn restart_host_task(task: &str, binary: &Path, name: &str) -> DaemonResult<()> {
        let _ = run(
            crate::process::command("schtasks").args(["/End", "/TN", task]),
            &format!("{name} stop"),
        );
        let copied = replace_service_copy(binary);
        run(
            crate::process::command("schtasks").args(["/Run", "/TN", task]),
            &format!("{name} start"),
        )?;
        copied
    }

    fn replace_service_copy(binary: &Path) -> DaemonResult<()> {
        let destination = service_binary(binary)?;
        while_held(|| install_windows_gui_copy(binary, &destination))
    }

    /// Retries `action` on a Host's GUI copy: the process of a Task just ended may still hold its
    /// executable for a moment.
    fn while_held(mut action: impl FnMut() -> DaemonResult<()>) -> DaemonResult<()> {
        let mut attempt = 0;
        loop {
            match action() {
                Ok(()) => return Ok(()),
                Err(_) if attempt < 50 => {
                    attempt += 1;
                    std::thread::sleep(std::time::Duration::from_millis(200));
                }
                Err(error) => return Err(error),
            }
        }
    }

    pub fn install_agent_host_slot(paths: &Paths, slot: usize) -> DaemonResult<()> {
        let daemon_id = DaemonConfig::load(&paths.config_file)?.daemon_id;
        let binary = paths.agent_slot_binary(slot);
        let xml = render_agent_task(
            &service_binary(&binary)?,
            &paths.state_dir,
            Some(&paths.agent_slot_endpoint(slot)),
            &daemon_id.to_string(),
            task_user().as_deref(),
        );
        let file = slot_task_file(slot)?;
        atomic_write(&file, &encode_task(&xml), false)?;
        let task = slot_task_name(slot);
        run(
            crate::process::command("schtasks")
                .args(["/Create", "/TN", &task, "/XML"])
                .arg(&file)
                .arg("/F"),
            "Agent Host slot task registration",
        )?;
        restart_host_task(&task, &binary, "Agent Host slot")
    }

    pub fn agent_host_slot_registered(slot: usize) -> bool {
        slot_task_file(slot).is_ok_and(|file| file.is_file())
    }

    /// Ends the slot's Task and removes it. Its GUI copy goes once its process has let it go, so
    /// the slot's directory can be removed next.
    pub fn remove_agent_host_slot(slot: usize) -> DaemonResult<()> {
        let task = slot_task_name(slot);
        let _ = run(
            crate::process::command("schtasks").args(["/End", "/TN", &task]),
            "Agent Host slot stop",
        );
        let _ = run(
            crate::process::command("schtasks").args(["/Delete", "/TN", &task, "/F"]),
            "Agent Host slot task removal",
        );
        let file = slot_task_file(slot)?;
        if file.exists() {
            std::fs::remove_file(file)?;
        }
        let copy = service_binary(&Paths::discover()?.agent_slot_binary(slot))?;
        while_held(|| match std::fs::remove_file(&copy) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
            _ => Ok(()),
        })
    }

    /// Restarts the first slot's Task on the binary the slot now holds, which ending the Task lets
    /// its GUI copy take.
    pub fn restart_agent_host() -> DaemonResult<()> {
        restart_host_task(
            AGENT_TASK_NAME,
            &Paths::discover()?.agent_binary,
            "ACP Agent Host",
        )
    }

    pub fn restart_terminal_host() -> DaemonResult<()> {
        restart_host_task(
            TERMINAL_TASK_NAME,
            &Paths::discover()?.terminal_binary,
            "Terminal Host",
        )
    }

    pub fn uninstall() -> DaemonResult<()> {
        let slots = (1..crate::config::AGENT_HOST_SLOTS)
            .map(slot_task_name)
            .collect::<Vec<_>>();
        for (task, action) in [
            (TASK_NAME, "Task Scheduler stop"),
            (AGENT_TASK_NAME, "Agent Host stop"),
            (TERMINAL_TASK_NAME, "Terminal Host stop"),
        ]
        .into_iter()
        .chain(
            slots
                .iter()
                .map(|task| (task.as_str(), "Agent Host slot stop")),
        ) {
            let _ = run(
                crate::process::command("schtasks").args(["/End", "/TN", task]),
                action,
            );
            let _ = run(
                crate::process::command("schtasks").args(["/Delete", "/TN", task, "/F"]),
                "Task Scheduler removal",
            );
        }
        let slot_files = (1..crate::config::AGENT_HOST_SLOTS)
            .map(slot_task_file)
            .collect::<DaemonResult<Vec<_>>>()?;
        for path in [task_file()?, agent_task_file()?, terminal_task_file()?]
            .into_iter()
            .chain(slot_files)
        {
            if path.exists() {
                std::fs::remove_file(path)?;
            }
        }
        Ok(())
    }

    /// The account the Daemon runs as. A logon trigger without a user fires for every user, and only
    /// an elevated process may register one, so the updater, which runs without elevation, could
    /// never re-register the tasks. Naming the account keeps that registration unprivileged.
    fn task_user() -> Option<String> {
        if let Some(account) = sam_account() {
            return Some(account);
        }
        let user = crate::env::windows_username()?;
        Some(match crate::env::windows_userdomain() {
            Some(domain) => format!("{domain}\\{user}"),
            None => user,
        })
    }

    /// The account as Windows itself names it (`COMPUTER\user` or `DOMAIN\user`). The environment
    /// is not reliable for this: an OpenSSH session gives a local account its workgroup as
    /// `USERDOMAIN`, a name no Task accepts.
    fn sam_account() -> Option<String> {
        use windows_sys::Win32::Security::Authentication::Identity::{
            GetUserNameExW, NameSamCompatible,
        };
        let mut name = [0u16; 512];
        let mut length = name.len() as u32;
        // SAFETY: `name` is writable for `length` UTF-16 units, and `length` is a valid pointer.
        let found = unsafe { GetUserNameExW(NameSamCompatible, name.as_mut_ptr(), &mut length) };
        let account = String::from_utf16(name.get(..length as usize)?).ok()?;
        (found && account.contains('\\')).then_some(account)
    }

    fn render_task(binary: &Path, config: &Path, user: Option<&str>) -> String {
        render_scheduled_task(
            binary,
            &format!("daemon run --config \"{}\"", config.to_string_lossy()),
            user,
        )
    }

    fn render_terminal_task(
        binary: &Path,
        state_dir: &Path,
        daemon_id: &str,
        user: Option<&str>,
    ) -> String {
        render_scheduled_task(
            binary,
            &format!(
                "terminal-host run --state-dir \"{}\" --daemon-id {}",
                state_dir.to_string_lossy(),
                daemon_id,
            ),
            user,
        )
    }

    /// The first slot's Host listens in the state directory; another slot's in `endpoint_dir`.
    fn render_agent_task(
        binary: &Path,
        state_dir: &Path,
        endpoint_dir: Option<&Path>,
        daemon_id: &str,
        user: Option<&str>,
    ) -> String {
        let endpoint = endpoint_dir
            .map(|dir| format!(" --endpoint-dir \"{}\"", dir.to_string_lossy()))
            .unwrap_or_default();
        render_scheduled_task(
            binary,
            &format!(
                "agent-host run --state-dir \"{}\"{endpoint} --daemon-id {}",
                state_dir.to_string_lossy(),
                daemon_id,
            ),
            user,
        )
    }

    fn render_scheduled_task(binary: &Path, arguments: &str, user: Option<&str>) -> String {
        let user = user
            .map(|user| format!("<UserId>{}</UserId>", xml(user)))
            .unwrap_or_default();
        format!(
            "<?xml version=\"1.0\" encoding=\"UTF-16\"?><Task version=\"1.4\" xmlns=\"http://schemas.microsoft.com/windows/2004/02/mit/task\"><Triggers><LogonTrigger><Enabled>true</Enabled>{user}</LogonTrigger></Triggers><Principals><Principal id=\"Author\">{user}<LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure></Settings><Actions Context=\"Author\"><Exec><Command>{}</Command><Arguments>{}</Arguments></Exec></Actions></Task>",
            xml(&binary.to_string_lossy()),
            xml(arguments),
        )
    }

    fn encode_task(xml: &str) -> Vec<u8> {
        let mut bytes = vec![0xff, 0xfe];
        for unit in xml.encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        bytes
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn task_uses_valid_encoding_and_restart_interval() {
            let task = render_task(
                Path::new(r"C:\Program Files\Stoa\bin\service\stoa.exe"),
                Path::new(r"C:\Users\owner\config.json"),
                Some(r"DESKTOP\Owner & Co"),
            );
            // The logon trigger and principal name the account, so no elevation is required.
            assert!(task.contains(
                r"<LogonTrigger><Enabled>true</Enabled><UserId>DESKTOP\Owner &amp; Co</UserId></LogonTrigger>"
            ));
            assert!(task.contains(
                r#"<Principal id="Author"><UserId>DESKTOP\Owner &amp; Co</UserId><LogonType>"#
            ));
            assert!(task.contains("encoding=\"UTF-16\""));
            assert!(task.contains("<Interval>PT1M</Interval>"));
            assert!(task.contains(r"bin\service\stoa.exe</Command>"));
            assert!(task.contains(
                r#"<Arguments>daemon run --config &quot;C:\Users\owner\config.json&quot;</Arguments>"#
            ));
            assert!(!task.contains("powershell"));
            assert!(!task.contains("credential"));
            let encoded = encode_task(&task);
            assert_eq!(&encoded[..2], &[0xff, 0xfe]);
            let decoded = String::from_utf16(
                &encoded[2..]
                    .chunks_exact(2)
                    .map(|bytes| u16::from_le_bytes([bytes[0], bytes[1]]))
                    .collect::<Vec<_>>(),
            )
            .unwrap();
            assert_eq!(decoded, task);
        }

        /// Each Agent Host slot has a Task of its own that runs the GUI copy of its slot's binary
        /// and listens in the slot's directory; the first keeps the Task Hosts always ran in.
        #[test]
        fn each_agent_host_slot_has_a_task_of_its_own() {
            let paths = Paths::from_root(std::path::PathBuf::from(r"C:\Users\Owner\Stoa")).unwrap();
            let daemon_id = "019c0000-0000-7000-8000-000000000000";
            let task = |slot: usize| {
                render_agent_task(
                    &service_binary(&paths.agent_slot_binary(slot)).unwrap(),
                    &paths.state_dir,
                    (slot > 0)
                        .then(|| paths.agent_slot_endpoint(slot))
                        .as_deref(),
                    daemon_id,
                    Some(r"DESKTOP\Owner"),
                )
            };
            assert!(task(0).contains(
                r#"<Command>C:\Users\Owner\Stoa\state\agent-host\service\stoa-agent-host.exe</Command><Arguments>agent-host run --state-dir &quot;C:\Users\Owner\Stoa\state&quot; --daemon-id 019c0000-0000-7000-8000-000000000000</Arguments>"#
            ));
            assert!(task(1).contains(
                r#"<Command>C:\Users\Owner\Stoa\state\agent-host-secondary\service\stoa-agent-host.exe</Command><Arguments>agent-host run --state-dir &quot;C:\Users\Owner\Stoa\state&quot; --endpoint-dir &quot;C:\Users\Owner\Stoa\state\agent-host-secondary&quot; --daemon-id 019c0000-0000-7000-8000-000000000000</Arguments>"#
            ));
            assert!(task(3).contains(
                r#"<Command>C:\Users\Owner\Stoa\state\agent-host-3\service\stoa-agent-host.exe</Command>"#
            ));
            assert!(
                task(3).contains(
                    r#"--endpoint-dir &quot;C:\Users\Owner\Stoa\state\agent-host-3&quot;"#
                )
            );
            // Like the first, a slot's Task is the user's own: the updater registers it unelevated.
            for slot in 0..crate::config::AGENT_HOST_SLOTS {
                assert!(task(slot).contains(
                    r"<LogonTrigger><Enabled>true</Enabled><UserId>DESKTOP\Owner</UserId></LogonTrigger>"
                ));
                assert!(task(slot).contains("<RunLevel>LeastPrivilege</RunLevel>"));
            }
            let names = (1..crate::config::AGENT_HOST_SLOTS)
                .map(slot_task_name)
                .collect::<Vec<_>>();
            assert_eq!(
                names,
                [
                    "Stoa ACP Agent Host Secondary",
                    "Stoa ACP Agent Host 2",
                    "Stoa ACP Agent Host 3"
                ]
            );
            // A slot's Task is not mistaken for the first one's when its state is read.
            let states = "Stoa ACP Agent Host Secondary\tRunning\r\nStoa ACP Agent Host\tReady";
            assert!(!scheduled_task_running(states, AGENT_TASK_NAME));
            assert!(scheduled_task_running(states, &names[0]));
        }

        #[test]
        fn service_binary_keeps_the_name_in_an_isolated_directory() {
            assert_eq!(
                service_binary(Path::new(r"C:\Stoa\agent-host\stoa-agent-host.exe")).unwrap(),
                Path::new(r"C:\Stoa\agent-host\service\stoa-agent-host.exe")
            );
        }
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
mod platform {
    use super::*;

    pub fn install(_paths: &Paths) -> DaemonResult<()> {
        Err(DaemonError::installation("unsupported service manager"))
    }
    pub fn preflight() -> DaemonResult<()> {
        Err(DaemonError::installation("unsupported service manager"))
    }
    pub fn start_registered_hosts() -> DaemonResult<RegisteredHostServices> {
        Ok(RegisteredHostServices::default())
    }
    pub fn validate_host_supervision() -> DaemonResult<()> {
        Ok(())
    }
    pub fn prepare_binary_replace() -> DaemonResult<()> {
        Ok(())
    }
    pub fn status() -> DaemonResult<String> {
        Err(DaemonError::installation("unsupported service manager"))
    }
    pub fn restart() -> DaemonResult<()> {
        Err(DaemonError::installation("unsupported service manager"))
    }
    pub fn restart_hosts() -> DaemonResult<()> {
        Err(DaemonError::installation("unsupported service manager"))
    }
    pub fn restart_agent_host() -> DaemonResult<()> {
        Err(DaemonError::installation("unsupported service manager"))
    }
    pub fn restart_terminal_host() -> DaemonResult<()> {
        Err(DaemonError::installation("unsupported service manager"))
    }
    pub fn install_agent_host_slot(_paths: &Paths, _slot: usize) -> DaemonResult<()> {
        Err(DaemonError::installation(
            "this service manager runs one Agent Host at a time",
        ))
    }
    pub fn agent_host_slot_registered(_slot: usize) -> bool {
        false
    }
    pub fn remove_agent_host_slot(_slot: usize) -> DaemonResult<()> {
        Ok(())
    }
    pub fn uninstall() -> DaemonResult<()> {
        Err(DaemonError::installation("unsupported service manager"))
    }
}
