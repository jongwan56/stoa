//! Inspect the Host's built-in executables only on request. An update always derives the
//! command again on the Host. No client-provided path, package or argument is executed.
use super::{BUILTINS, Builtin, standard_inventory};
use crate::{
    agent::ShellEnvironment,
    agent_runtime::native,
    error::{DaemonError, DaemonResult},
    login_path::SearchPath,
};
use semver::Version;
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use stoa_protocol::{HostAgentsAction, HostCli};
use tokio::{sync::Mutex, time::timeout};

static UPDATE: Mutex<()> = Mutex::const_new(());

struct Install {
    path: PathBuf,
    args: Vec<String>,
    env: ShellEnvironment,
    updater: Option<Updater>,
    source: Source,
}

enum Source {
    Manifest(String),
    ClaudeChannel,
}

enum Updater {
    Brew(PathBuf, &'static str),
    Npm(PathBuf, &'static str),
    Native,
}

impl Updater {
    fn name(&self) -> &'static str {
        match self {
            Self::Brew(..) => "Homebrew",
            Self::Npm(..) => "npm",
            Self::Native => "CLI",
        }
    }
}

fn agy_manifest() -> Option<String> {
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        "linux" => "linux",
        "windows" => "windows",
        _ => return None,
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        _ => return None,
    };
    let suffix = if cfg!(target_env = "musl") {
        "_musl"
    } else {
        ""
    };
    Some(format!(
        "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/{os}_{arch}{suffix}.json"
    ))
}

fn native_install(id: &str, real: &Path, env: &ShellEnvironment) -> bool {
    #[cfg(windows)]
    let home = env.get("USERPROFILE");
    #[cfg(not(windows))]
    let home = env.get("HOME");
    match id {
        "claude" => home.is_some_and(|home| {
            real.starts_with(Path::new(home).join(".local/share/claude/versions"))
        }),
        #[cfg(windows)]
        "antigravity" => env
            .get("LOCALAPPDATA")
            .is_some_and(|dir| real == Path::new(dir).join("agy/bin/agy.exe")),
        #[cfg(not(windows))]
        "antigravity" => home.is_some_and(|home| real == Path::new(home).join(".local/bin/agy")),
        _ => false,
    }
}

fn resolve(agent: &Builtin, options: &Value, login: &SearchPath) -> Option<Install> {
    let (program, args) = native::command(agent.id, options.get("command"))?;
    let mut env = login.env.clone();
    if let Some(values) = options["env"].as_object() {
        for (key, value) in values {
            env.insert(key.clone(), value.as_str()?.into());
        }
    }
    let path = native::executable(program, &env)?;
    #[cfg(unix)]
    let real = path.canonicalize().ok()?;
    #[cfg(windows)]
    let real = path.clone();
    let (package, cask) = match agent.id {
        "codex" => (Some("@openai/codex"), "codex"),
        "claude" => (Some("@anthropic-ai/claude-code"), "claude-code"),
        "copilot" => (Some("@github/copilot"), "copilot-cli"),
        "antigravity" => (None, "antigravity-cli"),
        _ => return None,
    };
    let mut source = Source::Manifest(match package {
        Some(name) => format!("https://registry.npmjs.org/{name}/latest"),
        None => agy_manifest()?,
    });
    let mut updater = None;
    if args.is_empty() {
        if let Some(brew) = native::executable("brew", &env)
            && let Some(prefix) = brew.parent().and_then(Path::parent)
            && real.starts_with(prefix.join("Caskroom").join(cask))
        {
            source = Source::Manifest(format!("https://formulae.brew.sh/api/cask/{cask}.json"));
            updater = Some(Updater::Brew(brew, cask));
        } else if let Some(name) = package
            && let Some(npm) = native::executable("npm", &env)
            && let Some(prefix) = npm.parent().and_then(Path::parent)
            && real.starts_with(prefix.join("lib/node_modules").join(name))
        {
            updater = Some(Updater::Npm(npm, name));
        } else if native_install(agent.id, &real, &env) {
            if agent.id == "claude" {
                source = Source::ClaudeChannel;
            }
            updater = Some(Updater::Native);
        }
    }
    Some(Install {
        path,
        args,
        env,
        updater,
        source,
    })
}

fn version(output: &str) -> Option<Version> {
    output
        .lines()
        .next()?
        .split_whitespace()
        .find_map(|word| Version::parse(word.trim_start_matches('v')).ok())
}

impl Install {
    fn command(&self, path: &Path) -> tokio::process::Command {
        let mut cmd = crate::process::async_command(path);
        cmd.env_clear()
            .envs(&self.env)
            .stdin(Stdio::null())
            .kill_on_drop(true);
        if let Some(home) = self
            .env
            .get(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        {
            cmd.current_dir(home);
        }
        cmd
    }

    async fn installed(&self) -> Option<Version> {
        let output = timeout(
            Duration::from_secs(4),
            self.command(&self.path)
                .args(&self.args)
                .arg("--version")
                .output(),
        )
        .await
        .ok()?
        .ok()?;
        if !output.status.success() {
            return None;
        }
        version(&String::from_utf8_lossy(&output.stdout))
    }

    async fn latest(&self, client: &reqwest::Client) -> Option<Version> {
        #[derive(serde::Deserialize)]
        struct Release {
            version: String,
        }
        let version = match &self.source {
            Source::Manifest(url) => {
                client
                    .get(url)
                    .send()
                    .await
                    .ok()?
                    .error_for_status()
                    .ok()?
                    .json::<Release>()
                    .await
                    .ok()?
                    .version
            }
            Source::ClaudeChannel => {
                let env = self.env.clone();
                let channel = stoa_text::spawn_blocking(move || {
                    let home = env.get(if cfg!(windows) { "USERPROFILE" } else { "HOME" })?;
                    crate::agent_runtime::claude_settings::update_channel(Path::new(home), &env)
                })
                .await
                .ok()??;
                client
                    .get(format!(
                        "https://downloads.claude.ai/claude-code-releases/{channel}"
                    ))
                    .send()
                    .await
                    .ok()?
                    .error_for_status()
                    .ok()?
                    .text()
                    .await
                    .ok()?
            }
        };
        // Homebrew includes the Antigravity build number after a comma.
        let number = match self.updater {
            Some(Updater::Brew(_, "antigravity-cli")) => version.split(',').next()?,
            _ => version.trim(),
        };
        let stable = Version::parse(number).ok()?;
        stable.pre.is_empty().then_some(stable)
    }

    async fn inspect(&self, client: &reqwest::Client) -> HostCli {
        let (installed, latest) = tokio::join!(self.installed(), self.latest(client));
        HostCli {
            path: self.path.display().to_string(),
            outdated: installed
                .as_ref()
                .zip(latest.as_ref())
                .is_some_and(|(a, b)| a.cmp_precedence(b).is_lt()),
            installed: installed.map(|v| v.to_string()),
            latest: latest.map(|v| v.to_string()),
            updater: self.updater.as_ref().map(|u| u.name().into()),
        }
    }

    async fn update(&self, client: &reqwest::Client, expected: &HostCli) -> DaemonResult<()> {
        let current = self.inspect(client).await;
        if &current != expected || !current.outdated {
            return Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.agents.cliChanged"
            )));
        }
        let target = current.latest.as_deref().ok_or_else(|| {
            DaemonError::said(stoa_protocol::agent_text!("daemonAgents.agents.cliChanged"))
        })?;
        let mut cmd = match &self.updater {
            Some(Updater::Brew(brew, name)) => {
                let mut cmd = self.command(brew);
                // Refresh the cask API for this explicit upgrade even when automatic
                // Homebrew updates are disabled. Leave the user's shell settings alone.
                cmd.env_remove("HOMEBREW_API_UPDATED")
                    .env("HOMEBREW_FORCE_API_AUTO_UPDATE", "1")
                    .env("HOMEBREW_API_AUTO_UPDATE_SECS", "0")
                    .args(["upgrade", "--cask", name]);
                cmd
            }
            Some(Updater::Npm(npm, name)) => {
                let mut cmd = self.command(npm);
                let prefix = npm
                    .parent()
                    .and_then(Path::parent)
                    .expect("npm installation prefix");
                cmd.args(["install", "--global", "--prefix"])
                    .arg(prefix)
                    .arg(format!("{name}@{target}"));
                cmd
            }
            Some(Updater::Native) => {
                let mut cmd = self.command(&self.path);
                cmd.arg("update");
                cmd
            }
            None => {
                return Err(DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.agents.cliManual"
                )));
            }
        };
        let status = timeout(
            Duration::from_secs(270),
            cmd.stdout(Stdio::null()).stderr(Stdio::null()).status(),
        )
        .await
        .map_err(|_| {
            DaemonError::said(stoa_protocol::agent_text!("daemonAgents.agents.cliTimeout"))
        })??;
        if !status.success() {
            return Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.agents.cliFailed",
                status = status.to_string()
            )));
        }
        Ok(())
    }
}

pub(super) async fn check(
    state: &Path,
    login: SearchPath,
    action: Option<HostAgentsAction>,
) -> DaemonResult<Value> {
    let client = crate::update::build_http_client(crate::update::http_client_builder(
        Duration::from_secs(5),
    ))?;
    let config = native::configuration(state).await?;
    let _guard;
    if let Some(HostAgentsAction::UpdateCli { id, expected }) = action {
        _guard = UPDATE.try_lock().map_err(|_| {
            DaemonError::said(stoa_protocol::agent_text!("daemonAgents.agents.cliBusy"))
        })?;
        let install = super::builtin(&id)
            .and_then(|agent| resolve(agent, &config[&id], &login))
            .ok_or_else(|| {
                DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.agents.executableMissing"
                ))
            })?;
        install.update(&client, &expected).await?;
    }
    let mut inventory = standard_inventory(state, &login).await.ok_or_else(|| {
        DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.agents.settingsUnavailable"
        ))
    })?;
    let mut checks = tokio::task::JoinSet::new();
    for agent in &BUILTINS {
        if let Some(install) = resolve(agent, &config[agent.id], &login) {
            let client = client.clone();
            checks.spawn(async move { (agent.id, install.inspect(&client).await) });
        }
    }
    while let Some(result) = checks.join_next().await {
        let (id, cli) = result.map_err(|e| DaemonError::installation(e.to_string()))?;
        if let Some(agent) = inventory["agents"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|a| a["id"] == id)
        {
            agent["cli"] = json!(cli);
        }
    }
    Ok(inventory)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::PermissionsExt};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn only_the_checked_installation_can_update() {
        assert_eq!(version("codex-cli 0.177.3"), Some(Version::new(0, 177, 3)));
        assert_eq!(version("2.1.3 (Claude Code)"), Some(Version::new(2, 1, 3)));
        assert_eq!(
            version("GitHub Copilot CLI 1.2.3\nextra"),
            Some(Version::new(1, 2, 3))
        );
        let home = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(uuid::Uuid::now_v7().to_string());
        let bin = home.join(".local/bin");
        fs::create_dir_all(&bin).unwrap();
        let agy = bin.join("agy");
        fs::write(
            &agy,
            r#"#!/bin/sh
case "$1" in
  --version) cat "$HOME/version";;
  update) echo 1.5.30 > "$HOME/version";;
  *) exit 2;;
esac
"#,
        )
        .unwrap();
        fs::set_permissions(&agy, fs::Permissions::from_mode(0o755)).unwrap();
        fs::write(home.join("version"), "1.5.29").unwrap();
        let path = format!("{}:/bin:/usr/bin", bin.display());
        let login = SearchPath {
            path: path.clone().into(),
            env: ShellEnvironment::from([
                ("HOME".into(), home.display().to_string()),
                ("PATH".into(), path),
            ]),
            error: None,
        };
        let mut install = resolve(
            super::super::builtin("antigravity").unwrap(),
            &Value::Null,
            &login,
        )
        .unwrap();
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        install.source = Source::Manifest(format!("http://{}/", server.local_addr().unwrap()));
        let serve = tokio::spawn(async move {
            for _ in 0..5 {
                let (mut socket, _) = server.accept().await.unwrap();
                socket.readable().await.unwrap();
                let mut request = [0; 1024];
                assert!(socket.read(&mut request).await.unwrap() > 0);
                socket
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"version\":\"1.5.30\"}",
                    )
                    .await
                    .unwrap();
            }
        });
        let client = reqwest::Client::new();
        let expected = install.inspect(&client).await;
        assert!(expected.outdated);
        let mut changed = expected.clone();
        changed.path = "/different".into();
        assert!(install.update(&client, &changed).await.is_err());
        assert_eq!(install.installed().await, Some(Version::new(1, 5, 29)));
        install.update(&client, &expected).await.unwrap();
        assert_eq!(install.installed().await, Some(Version::new(1, 5, 30)));
        // A Homebrew installation can have a stale cask API cache even after
        // the upstream release is visible to the version check.
        let brew = bin.join("brew");
        fs::write(
            &brew,
            r#"#!/bin/sh
set -e
test "$*" = "upgrade --cask antigravity-cli"
test "$HOMEBREW_NO_AUTO_UPDATE" = 1
test "$HOMEBREW_FORCE_API_AUTO_UPDATE" = 1
test "$HOMEBREW_API_AUTO_UPDATE_SECS" = 0
test -z "$HOMEBREW_API_UPDATED"
echo 1.5.30 > "$HOME/version"
"#,
        )
        .unwrap();
        fs::set_permissions(&brew, fs::Permissions::from_mode(0o755)).unwrap();
        fs::write(home.join("version"), "1.5.29").unwrap();
        install
            .env
            .insert("HOMEBREW_NO_AUTO_UPDATE".into(), "1".into());
        install
            .env
            .insert("HOMEBREW_API_UPDATED".into(), "1".into());
        install.updater = Some(Updater::Brew(brew, "antigravity-cli"));
        let expected = install.inspect(&client).await;
        install.update(&client, &expected).await.unwrap();
        assert_eq!(install.installed().await, Some(Version::new(1, 5, 30)));
        serve.await.unwrap();
        fs::remove_dir_all(home).unwrap();
    }
}
