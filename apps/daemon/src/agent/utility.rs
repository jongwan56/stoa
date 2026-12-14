//! Provider discovery and session listing for this Daemon.
use super::*;

pub(super) async fn has_provider_override(state: &Path, provider: &str) -> bool {
    let config =
        tokio::fs::read(crate::agent_runtime::native::provider_home(state).join("config.json"))
            .await;
    uses_registry(config, provider)
}

fn uses_registry(config: std::io::Result<Vec<u8>>, provider: &str) -> bool {
    let value: Value = match config {
        Ok(bytes) => match serde_json::from_slice(&bytes) {
            Ok(value) => value,
            Err(_) => return true,
        },
        Err(error) => return error.kind() != std::io::ErrorKind::NotFound,
    };
    match value
        .pointer("/agents/providers")
        .and_then(|providers| providers.get(provider))
    {
        None => !value.is_object(),
        Some(value) => !value.as_object().is_some_and(|fields| {
            fields
                .iter()
                .all(|(key, value)| key == "enabled" && value == true)
        }),
    }
}

impl AgentManager {
    pub(super) async fn provider_fixture(
        &self,
        method: &str,
        args: Value,
    ) -> Option<DaemonResult<Value>> {
        #[cfg(any(test, feature = "test-support"))]
        if let Some(fixture) = self.utility_runtime.lock().await.clone() {
            return Some(fixture.request(method, args).await);
        }
        let _ = (method, args);
        None
    }

    /// The provider's native sessions for import, newest first. With `env`, the agent lists them
    /// as it runs in that environment, such as the shell an agent command was typed in, whose
    /// `CLAUDE_CONFIG_DIR` or `CODEX_HOME` says where they are; otherwise in the login shell's.
    /// `listing` chooses Claude Code's sessions; other agents list theirs as they do.
    pub(super) async fn list_provider_sessions(
        &self,
        provider: &str,
        cwd: &std::path::Path,
        include_all: bool,
        env: Option<&ShellEnvironment>,
        listing: super::native_claude::Listing,
    ) -> DaemonResult<Vec<LocalAgentSessionSummary>> {
        let native =
            super::native_codex::Launcher::for_provider_in(&self.provider_state_dir, provider, env)
                .await;
        let value = if let Some(codex) = native {
            codex.list(cwd, include_all).await?
        } else if provider == "claude"
            && !has_provider_override(&self.provider_state_dir, provider).await
        {
            match env {
                Some(env) => {
                    super::native_claude::list_with_environment(cwd, include_all, env, listing)
                        .await?
                }
                None => super::native_claude::list(cwd, include_all, listing).await?,
            }
        } else if let Some(environment) = crate::agent_runtime::native::claude_session_environment(
            &self.provider_state_dir,
            provider,
            env,
        )
        .await
        {
            super::native_claude::list_with_environment(cwd, include_all, &environment, listing)
                .await?
        } else if let Some(sessions) = crate::agent_runtime::native::list_acp_sessions(
            &self.provider_state_dir,
            provider,
            cwd,
            include_all,
            env,
        )
        .await
        {
            sessions?
        } else if let Some(result) = self
            .provider_fixture(
                "listSessions",
                json!([{"provider":provider,"cwd":cwd},include_all]),
            )
            .await
        {
            result?
        } else {
            return Err(crate::agent_runtime::native::provider_error(
                &self.provider_state_dir,
                provider,
            )
            .await);
        };
        let open = self.thread_panes.lock().await.clone();
        Ok(value
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|session| {
                let thread_id = session["threadId"].as_str()?.to_owned();
                let updated_at = session["updatedAt"].as_i64().unwrap_or_default();
                Some(LocalAgentSessionSummary {
                    open_pane_id: open.get(&thread_id).copied(),
                    name: session["title"].as_str().map(str::to_owned),
                    preview: session["preview"].as_str().unwrap_or_default().to_owned(),
                    cwd: session["cwd"].as_str().map(PathBuf::from)?,
                    model_provider: provider.to_owned(),
                    git_branch: session["gitBranch"].as_str().map(str::to_owned),
                    created_at: updated_at,
                    updated_at,
                    status: "notLoaded".into(),
                    thread_id,
                })
            })
            .collect())
    }

    /// The working directory of a native session, from the provider's session list as it reads
    /// in `cwd` (where a relative `CLAUDE_CONFIG_DIR` starts) and `env`, or the login shell's
    /// environment in the home directory.
    pub(super) async fn native_session_cwd(
        &self,
        provider: &str,
        thread_id: &str,
        place: Option<(&Path, &ShellEnvironment)>,
    ) -> DaemonResult<Option<PathBuf>> {
        let home = directories::BaseDirs::new()
            .map(|base| base.home_dir().to_path_buf())
            .unwrap_or_else(|| self.provider_state_dir.clone());
        let (cwd, env) = match place {
            Some((cwd, env)) => (cwd, Some(env)),
            None => (home.as_path(), None),
        };
        let sessions = self
            .list_provider_sessions(
                provider,
                cwd,
                true,
                env,
                super::native_claude::Listing::Every,
            )
            .await?;
        Ok(sessions
            .into_iter()
            .find(|session| session.thread_id == thread_id)
            .map(|session| session.cwd))
    }
}

/// Installs a provider override so the registry receives the requests in scripted tests.
#[cfg(any(test, all(unix, feature = "test-support")))]
pub(super) async fn install_utility_fixture(
    manager: &AgentManager,
    fixture: crate::agent_fixture::ProviderFixture,
) {
    let home = crate::agent_runtime::native::provider_home(&manager.provider_state_dir);
    tokio::fs::create_dir_all(&home).await.unwrap();
    tokio::fs::write(
        home.join("config.json"),
        br#"{"agents":{"providers":{"codex":{"command":["stoa-utility-fixture"]}}}}"#,
    )
    .await
    .unwrap();
    *manager.utility_runtime.lock().await = Some(fixture);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_provider_overrides_still_use_the_configured_registry() {
        assert!(!uses_registry(
            Err(std::io::ErrorKind::NotFound.into()),
            "codex"
        ));
        let config = br#"{"agents":{"providers":{"codex":{"enabled":true},"claude":{"enabled":false,"env":{"CLAUDE_CONFIG_DIR":"/alternate"}}}}}"#;
        assert!(!uses_registry(Ok(config.to_vec()), "codex"));
        assert!(uses_registry(Ok(config.to_vec()), "claude"));
    }
}
