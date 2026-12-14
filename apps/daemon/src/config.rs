use std::{fs, path::PathBuf};

use directories::BaseDirs;
use serde::{Deserialize, Serialize};
use stoa_domain::DaemonId;
use url::Url;

use crate::error::{DaemonError, DaemonResult};

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonConfig {
    pub server_url: Url,
    pub daemon_id: DaemonId,
}

/// How many Agent Host slots a Daemon runs at most; see `agent::handover`.
pub const AGENT_HOST_SLOTS: usize = 4;

/// The directory in the state directory where Agent Host slot `slot`, beyond the first, listens
/// and keeps its binary. The first slot listens in the state directory itself.
pub fn agent_slot_dir_name(slot: usize) -> String {
    if slot == 1 {
        "agent-host-secondary".into()
    } else {
        format!("agent-host-{slot}")
    }
}

#[derive(Clone, Debug)]
pub struct Paths {
    pub config_dir: PathBuf,
    pub state_dir: PathBuf,
    pub log_dir: PathBuf,
    pub config_file: PathBuf,
    pub credential_file: PathBuf,
    pub status_file: PathBuf,
    pub binary: PathBuf,
    /// The copy of this binary the first Agent Host slot runs; on macOS, inside its app bundle.
    pub agent_binary: PathBuf,
    /// The copy of this binary the Terminal Host runs; on macOS, inside its app bundle.
    pub terminal_binary: PathBuf,
    /// Files users attach to Agent messages. They are the user's, outside the state directory,
    /// and the Daemon never deletes them.
    pub uploads_dir: PathBuf,
}

impl Paths {
    pub fn discover() -> DaemonResult<Self> {
        let base = BaseDirs::new()
            .ok_or_else(|| DaemonError::configuration("user directories are unavailable"))?;
        #[cfg(target_os = "macos")]
        let (config_dir, state_dir, log_dir, binary) = {
            let root = base.data_dir().join("Stoa");
            (
                root.clone(),
                root.join("state"),
                base.home_dir().join("Library/Logs/Stoa"),
                root.join("bin/stoa"),
            )
        };
        #[cfg(target_os = "linux")]
        let (config_dir, state_dir, log_dir, binary) = {
            let config = base.config_dir().join("stoa");
            let state = base
                .state_dir()
                .unwrap_or_else(|| base.data_local_dir())
                .join("stoa");
            (
                config,
                state.clone(),
                state.join("logs"),
                base.home_dir().join(".local/bin/stoa"),
            )
        };
        #[cfg(target_os = "windows")]
        let (config_dir, state_dir, log_dir, binary) = {
            let root = base.data_local_dir().join("Stoa");
            (
                root.join("config"),
                root.join("state"),
                root.join("state/logs"),
                root.join("bin/stoa.exe"),
            )
        };
        Ok(Self::from_parts(
            config_dir,
            state_dir,
            log_dir,
            binary,
            base.home_dir().join(".stoa").join("uploads"),
        ))
    }

    pub fn from_config_file(config_file: PathBuf) -> DaemonResult<Self> {
        let config_dir = config_file
            .parent()
            .ok_or_else(|| DaemonError::configuration("config path has no parent"))?
            .to_path_buf();
        let mut paths = Self::discover()?;
        paths.config_dir = config_dir.clone();
        paths.config_file = config_file;
        paths.credential_file = config_dir.join("credential");
        Ok(paths)
    }

    pub fn from_root(root: PathBuf) -> DaemonResult<Self> {
        if !root.is_absolute() {
            return Err(DaemonError::configuration(
                "development Daemon root must be an absolute path",
            ));
        }
        Ok(Self::from_parts(
            root.join("config"),
            root.join("state"),
            root.join("logs"),
            root.join("bin")
                .join(if cfg!(windows) { "stoa.exe" } else { "stoa" }),
            root.join("uploads"),
        ))
    }

    fn from_parts(
        config_dir: PathBuf,
        state_dir: PathBuf,
        log_dir: PathBuf,
        binary: PathBuf,
        uploads_dir: PathBuf,
    ) -> Self {
        let agent_binary = agent_binary_path(&state_dir);
        let terminal_binary = terminal_binary_path(&state_dir);
        Self {
            config_file: config_dir.join("config.json"),
            credential_file: config_dir.join("credential"),
            status_file: state_dir.join("status.json"),
            config_dir,
            state_dir,
            log_dir,
            binary,
            agent_binary,
            terminal_binary,
            uploads_dir,
        }
    }

    /// Where Agent Host slot `slot` listens: the state directory for the first slot, a directory
    /// of its own for the others, where a newer generation starts while older Hosts still run Panes.
    pub fn agent_slot_endpoint(&self, slot: usize) -> PathBuf {
        if slot == 0 {
            self.state_dir.clone()
        } else {
            self.state_dir.join(agent_slot_dir_name(slot))
        }
    }

    /// The copy of this binary Agent Host slot `slot` runs; on macOS, inside the slot's app
    /// bundle.
    pub fn agent_slot_binary(&self, slot: usize) -> PathBuf {
        if slot == 0 {
            self.agent_binary.clone()
        } else {
            #[cfg(target_os = "macos")]
            let binary = HostBundle::Agent.executable_in(&self.agent_slot_bundle(slot));
            #[cfg(not(target_os = "macos"))]
            let binary = self.agent_slot_endpoint(slot).join(AGENT_HOST_EXECUTABLE);
            binary
        }
    }

    /// The directory that holds what Agent Host slot `slot` runs.
    #[cfg(target_os = "macos")]
    pub fn agent_slot_dir(&self, slot: usize) -> PathBuf {
        if slot == 0 {
            self.state_dir.join("agent-host")
        } else {
            self.agent_slot_endpoint(slot)
        }
    }

    /// The app bundle Agent Host slot `slot` runs from.
    #[cfg(target_os = "macos")]
    pub fn agent_slot_bundle(&self, slot: usize) -> PathBuf {
        self.agent_slot_dir(slot).join(HostBundle::FILE_NAME)
    }

    /// The app bundle that supplies both the macOS Daemon service and the shell command.
    #[cfg(target_os = "macos")]
    pub fn daemon_bundle(&self) -> PathBuf {
        self.state_dir
            .join("daemon-service")
            .join(HostBundle::FILE_NAME)
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn bundled_daemon_binary(&self) -> PathBuf {
        HostBundle::Daemon.executable_in(&self.daemon_bundle())
    }

    /// What the Daemon service runs: on macOS the executable in its bundle, elsewhere the stable
    /// binary.
    pub fn daemon_program(&self) -> PathBuf {
        #[cfg(target_os = "macos")]
        let program = self.bundled_daemon_binary();
        #[cfg(not(target_os = "macos"))]
        let program = self.binary.clone();
        program
    }

    /// The app bundle the macOS Terminal Host runs from.
    #[cfg(target_os = "macos")]
    pub fn terminal_bundle(&self) -> PathBuf {
        self.state_dir
            .join("terminal-host")
            .join(HostBundle::FILE_NAME)
    }

    pub fn prepare(&self) -> DaemonResult<()> {
        for path in [&self.config_dir, &self.state_dir, &self.log_dir] {
            fs::create_dir_all(path)?;
        }
        if let Some(parent) = self.binary.parent() {
            fs::create_dir_all(parent)?;
        }
        // A macOS bundle is put in place whole, by `host_bundle::install`.
        #[cfg(not(target_os = "macos"))]
        if let Some(parent) = self.agent_binary.parent() {
            fs::create_dir_all(parent)?;
        }
        #[cfg(not(target_os = "macos"))]
        if let Some(parent) = self.terminal_binary.parent() {
            fs::create_dir_all(parent)?;
        }
        Ok(())
    }
}

/// The name of the Agent Host's executable, in a bundle or bare.
pub const AGENT_HOST_EXECUTABLE: &str = if cfg!(windows) {
    "stoa-agent-host.exe"
} else {
    "stoa-agent-host"
};

const TERMINAL_HOST_EXECUTABLE: &str = if cfg!(windows) {
    "stoa-terminal-host.exe"
} else {
    "stoa-terminal-host"
};

/// The macOS Host processes, each run from an app bundle. macOS identifies a bundled program by its
/// bundle identifier and signature where it identifies a bare one by its path, and every one of
/// these bundles carries one identifier and signature, so a permission granted to any of them
/// holds for all (`host_bundle`).
#[cfg(target_os = "macos")]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HostBundle {
    Daemon,
    Agent,
    Terminal,
}

#[cfg(target_os = "macos")]
impl HostBundle {
    // Some macOS UI uses the directory's basename in place of the display name.
    pub(crate) const NAME: &'static str = "Stoa Daemon";
    pub(crate) const FILE_NAME: &'static str = "Stoa Daemon.app";

    pub const fn executable(self) -> &'static str {
        match self {
            Self::Daemon => "stoa",
            Self::Agent => AGENT_HOST_EXECUTABLE,
            Self::Terminal => TERMINAL_HOST_EXECUTABLE,
        }
    }

    /// The executable inside `bundle`.
    pub fn executable_in(self, bundle: &std::path::Path) -> PathBuf {
        bundle.join("Contents/MacOS").join(self.executable())
    }
}

fn agent_binary_path(state_dir: &std::path::Path) -> PathBuf {
    let directory = state_dir.join("agent-host");
    #[cfg(target_os = "macos")]
    let binary = HostBundle::Agent.executable_in(&directory.join(HostBundle::FILE_NAME));
    #[cfg(not(target_os = "macos"))]
    let binary = directory.join(AGENT_HOST_EXECUTABLE);
    binary
}

/// On macOS, inside the Terminal Host's bundle.
fn terminal_binary_path(state_dir: &std::path::Path) -> PathBuf {
    let directory = state_dir.join("terminal-host");
    #[cfg(target_os = "macos")]
    let binary = HostBundle::Terminal.executable_in(&directory.join(HostBundle::FILE_NAME));
    #[cfg(not(target_os = "macos"))]
    let binary = directory.join(TERMINAL_HOST_EXECUTABLE);
    binary
}

impl DaemonConfig {
    pub fn load(path: &std::path::Path) -> DaemonResult<Self> {
        let config = serde_json::from_slice::<Self>(&fs::read(path)?)?;
        config.validate()?;
        Ok(config)
    }

    pub fn validate(&self) -> DaemonResult<()> {
        if self.server_url.scheme() != "https"
            && !(self.server_url.scheme() == "http"
                && matches!(
                    self.server_url.host_str(),
                    Some("localhost" | "127.0.0.1" | "[::1]")
                ))
        {
            return Err(DaemonError::configuration(
                "server URL must use HTTPS except for localhost development",
            ));
        }
        Ok(())
    }
}

pub fn read_credential(path: &std::path::Path) -> DaemonResult<String> {
    let value = fs::read_to_string(path)?;
    let value = value.trim();
    if value.is_empty() {
        return Err(DaemonError::configuration("credential is empty"));
    }
    Ok(value.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn development_root_contains_every_runtime_path() {
        let root = std::env::temp_dir().join("stoa-development-root-test");
        let paths = Paths::from_root(root.clone()).unwrap();
        for path in [
            &paths.config_dir,
            &paths.state_dir,
            &paths.log_dir,
            &paths.config_file,
            &paths.credential_file,
            &paths.status_file,
            &paths.binary,
            &paths.agent_binary,
            &paths.terminal_binary,
        ] {
            assert!(
                path.starts_with(&root),
                "{} escaped the root",
                path.display()
            );
        }
    }

    #[test]
    fn development_root_must_be_absolute() {
        assert!(Paths::from_root(PathBuf::from("relative")).is_err());
    }
}
