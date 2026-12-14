use std::time::Duration;

use stoa_protocol::{
    AgentNotificationMode, AgentPaneNotificationsUpdate, DaemonAgentForkCreateResponse,
    DaemonAgentPaneCreateResponse, DaemonClosedItemRestoreRequest, DaemonClosedItemRestoreResponse,
    DaemonPaneCloseResponse, DaemonRootAgentPaneOpenResponse,
    DaemonSubagentProjectionCreateResponse, ErrorResponse, InstallSessionCreated,
    InstallSessionPollRequest, InstallSessionPollResponse, InstallSessionRequest,
};
use url::Url;
use uuid::Uuid;

use crate::error::{DaemonError, DaemonResult};

#[derive(Clone)]
pub struct ServerApi {
    client: reqwest::Client,
    base_url: Url,
}

impl ServerApi {
    pub fn new(base_url: Url) -> DaemonResult<Self> {
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .user_agent(crate::USER_AGENT)
            .build()?;
        Ok(Self { client, base_url })
    }

    pub fn pane_url(&self, pane_id: stoa_domain::PaneId) -> Option<String> {
        let origin = self.base_url.origin();
        origin
            .is_tuple()
            .then(|| format!("{}/open?paneId={pane_id}", origin.ascii_serialization()))
    }

    pub async fn begin_install(
        &self,
        existing_daemon_id: Option<stoa_domain::DaemonId>,
        setup_code: Option<&str>,
        verifier: Option<&str>,
    ) -> DaemonResult<InstallSessionCreated> {
        let response = self
            .client
            .post(self.endpoint("api/install-sessions")?)
            // Approvers see the hostname; the Server keeps it only until the request is decided.
            .json(&InstallSessionRequest {
                hostname: Some(hostname()),
                platform: std::env::consts::OS.into(),
                architecture: std::env::consts::ARCH.into(),
                daemon_version: crate::DAEMON_VERSION.into(),
                existing_daemon_id,
                setup_code: setup_code.map(str::to_owned),
                verifier: verifier.map(str::to_owned),
            })
            .send()
            .await?;
        decode(response).await
    }

    pub async fn revoke_credential(
        &self,
        daemon_id: stoa_domain::DaemonId,
        credential: &str,
    ) -> DaemonResult<()> {
        let response = self
            .client
            .post(self.endpoint(&format!("api/daemons/{daemon_id}/credential/revoke"))?)
            .bearer_auth(credential)
            .json(&serde_json::json!({}))
            .send()
            .await?;
        if !response.status().is_success() {
            return Err(DaemonError::installation(format!(
                "credential revocation returned {}",
                response.status()
            )));
        }
        Ok(())
    }

    /// Whether the Server still accepts `credential` for `daemon`: `false` when it refuses it, as
    /// it does once a newer setup code superseded a Host that never connected.
    pub(crate) async fn accepts_credential(
        &self,
        daemon: stoa_domain::DaemonId,
        credential: &str,
    ) -> DaemonResult<bool> {
        let response = self
            .client
            .get(self.endpoint(&format!("api/daemons/{daemon}/key-state"))?)
            .bearer_auth(credential)
            .send()
            .await?;
        if response.status() == reqwest::StatusCode::UNAUTHORIZED {
            return Ok(false);
        }
        response.error_for_status()?;
        Ok(true)
    }

    /// A one-time invitation for a device to use this Daemon, on a devices-mode Server.
    pub(crate) async fn get_key_state(
        &self,
        daemon: stoa_domain::DaemonId,
        credential: &str,
    ) -> DaemonResult<stoa_protocol::HostKeyState> {
        let response = self
            .client
            .get(self.endpoint(&format!("api/daemons/{daemon}/key-state"))?)
            .bearer_auth(credential)
            .send()
            .await?;
        Ok(response.error_for_status()?.json().await?)
    }

    pub(crate) async fn notice_location(
        &self,
        daemon: stoa_domain::DaemonId,
        credential: &str,
        pane: stoa_domain::PaneId,
    ) -> DaemonResult<Option<stoa_protocol::NoticeLocation>> {
        let response = self
            .client
            .get(self.endpoint(&format!("api/daemons/{daemon}/notice-locations/{pane}"))?)
            .bearer_auth(credential)
            .send()
            .await?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        Ok(Some(response.error_for_status()?.json().await?))
    }

    pub(crate) async fn key_reset_status(
        &self,
        daemon: stoa_domain::DaemonId,
        credential: &str,
        reset_id: uuid::Uuid,
    ) -> DaemonResult<Option<stoa_protocol::KeyResetView>> {
        let response = self
            .client
            .get(self.endpoint(&format!("api/daemons/{daemon}/key-resets/{reset_id}"))?)
            .bearer_auth(credential)
            .send()
            .await?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        Ok(Some(response.error_for_status()?.json().await?))
    }

    pub(crate) async fn start_key_reset(
        &self,
        daemon: stoa_domain::DaemonId,
        credential: &str,
        request: &stoa_protocol::KeyResetRequest,
    ) -> DaemonResult<stoa_protocol::KeyResetView> {
        let response = self
            .client
            .post(self.endpoint(&format!("api/daemons/{daemon}/key-resets"))?)
            .bearer_auth(credential)
            .json(request)
            .send()
            .await?;
        Ok(response.error_for_status()?.json().await?)
    }

    pub(crate) async fn get_sealed_records(
        &self,
        daemon: stoa_domain::DaemonId,
        credential: &str,
        generation: u32,
    ) -> DaemonResult<Vec<stoa_protocol::HostSealedRecord>> {
        let response = self
            .client
            .get(self.endpoint(&format!(
                "api/daemons/{daemon}/sealed?generation={generation}"
            ))?)
            .bearer_auth(credential)
            .send()
            .await?;
        Ok(response.error_for_status()?.json().await?)
    }

    pub(crate) async fn post_key_request(
        &self,
        daemon: stoa_domain::DaemonId,
        credential: &str,
        suffix: &str,
        body: &impl serde::Serialize,
    ) -> DaemonResult<()> {
        let response = self
            .client
            .post(self.endpoint(&format!("api/daemons/{daemon}/{suffix}"))?)
            .bearer_auth(credential)
            .json(body)
            .send()
            .await?;
        response.error_for_status()?;
        Ok(())
    }

    pub async fn create_invite(
        &self,
        daemon_id: stoa_domain::DaemonId,
        credential: &str,
        verifier: String,
    ) -> DaemonResult<stoa_protocol::AccessInvite> {
        let response = self
            .client
            .post(self.endpoint(&format!("api/daemons/{daemon_id}/invites"))?)
            .bearer_auth(credential)
            .json(&stoa_protocol::DaemonKeyInvitation { verifier })
            .send()
            .await?;
        decode(response).await
    }

    pub async fn create_git_pane(
        &self,
        daemon_id: stoa_domain::DaemonId,
        credential: &str,
        request: &stoa_protocol::StoredGitPaneCreate,
    ) -> DaemonResult<DaemonAgentPaneCreateResponse> {
        let response = self
            .client
            .post(self.endpoint(&format!("api/daemons/{daemon_id}/git-panes"))?)
            .bearer_auth(credential)
            .json(request)
            .send()
            .await?;
        decode(response).await
    }

    pub async fn create_session_picker_pane(
        &self,
        daemon_id: stoa_domain::DaemonId,
        credential: &str,
        request: &stoa_protocol::StoredSessionPickerCreate,
    ) -> DaemonResult<DaemonAgentPaneCreateResponse> {
        let response = self
            .client
            .post(self.endpoint(&format!("api/daemons/{daemon_id}/session-picker-panes"))?)
            .bearer_auth(credential)
            .json(request)
            .send()
            .await?;
        decode(response).await
    }

    pub async fn pane_tag_origin(
        &self,
        daemon: stoa_domain::DaemonId,
        credential: &str,
        pane: stoa_domain::PaneId,
    ) -> DaemonResult<stoa_domain::PaneId> {
        let response = self
            .client
            .get(self.endpoint(&format!("api/daemons/{daemon}/panes/{pane}/tag-origin"))?)
            .bearer_auth(credential)
            .send()
            .await?;
        decode(response).await
    }

    pub async fn pane_content(
        &self,
        daemon_id: stoa_domain::DaemonId,
        credential: &str,
        pane_id: stoa_domain::PaneId,
    ) -> DaemonResult<stoa_protocol::StoredPaneContent> {
        decode(
            self.client
                .get(self.endpoint(&format!("api/daemons/{daemon_id}/panes/{pane_id}/content"))?)
                .bearer_auth(credential)
                .send()
                .await?,
        )
        .await
    }

    pub async fn create_agent_pane(
        &self,
        daemon_id: stoa_domain::DaemonId,
        credential: &str,
        request: &stoa_protocol::StoredAgentCreate,
    ) -> DaemonResult<DaemonAgentPaneCreateResponse> {
        let response = self
            .client
            .post(self.endpoint(&format!("api/daemons/{daemon_id}/agent-panes"))?)
            .bearer_auth(credential)
            .json(request)
            .send()
            .await?;
        decode(response).await
    }

    pub async fn bind_agent_session(
        &self,
        daemon_id: stoa_domain::DaemonId,
        credential: &str,
        pane_id: stoa_domain::PaneId,
        request: &stoa_protocol::StoredAgentBind,
    ) -> DaemonResult<()> {
        let response = self
            .client
            .post(self.endpoint(&format!(
                "api/daemons/{daemon_id}/agent-panes/{pane_id}/session"
            ))?)
            .bearer_auth(credential)
            .json(request)
            .send()
            .await?;
        decode(response).await
    }

    pub async fn create_subagent_projection(
        &self,
        daemon_id: stoa_domain::DaemonId,
        credential: &str,
        request: &stoa_protocol::StoredSubagentCreate,
    ) -> DaemonResult<DaemonSubagentProjectionCreateResponse> {
        let response = self
            .client
            .post(self.endpoint(&format!("api/daemons/{daemon_id}/subagent-projections"))?)
            .bearer_auth(credential)
            .json(request)
            .send()
            .await?;
        decode(response).await
    }

    pub async fn create_agent_fork(
        &self,
        daemon_id: stoa_domain::DaemonId,
        credential: &str,
        request: &stoa_protocol::StoredAgentFork,
    ) -> DaemonResult<DaemonAgentForkCreateResponse> {
        let response = self
            .client
            .post(self.endpoint(&format!("api/daemons/{daemon_id}/agent-forks"))?)
            .bearer_auth(credential)
            .json(request)
            .send()
            .await?;
        decode(response).await
    }

    pub async fn daemon_layout(
        &self,
        daemon_id: stoa_domain::DaemonId,
        credential: &str,
    ) -> DaemonResult<stoa_protocol::StoredDaemonLayout> {
        let response = self
            .client
            .get(self.endpoint(&format!("api/daemons/{daemon_id}/layout"))?)
            .bearer_auth(credential)
            .send()
            .await?;
        decode(response).await
    }

    pub async fn open_root_agent_pane(
        &self,
        daemon_id: stoa_domain::DaemonId,
        credential: &str,
        request: &stoa_protocol::StoredAgentOpen,
    ) -> DaemonResult<DaemonRootAgentPaneOpenResponse> {
        let response = self
            .client
            .post(self.endpoint(&format!("api/daemons/{daemon_id}/agent-panes/open"))?)
            .bearer_auth(credential)
            .json(request)
            .send()
            .await?;
        decode(response).await
    }

    pub async fn set_pane_notifications(
        &self,
        daemon_id: stoa_domain::DaemonId,
        credential: &str,
        pane_id: stoa_domain::PaneId,
        notifications: AgentNotificationMode,
    ) -> DaemonResult<AgentPaneNotificationsUpdate> {
        let response = self
            .client
            .post(self.endpoint(&format!(
                "api/daemons/{daemon_id}/agent-panes/{pane_id}/notifications"
            ))?)
            .bearer_auth(credential)
            .json(&AgentPaneNotificationsUpdate { notifications })
            .send()
            .await?;
        decode(response).await
    }

    pub async fn mark_pane_read(
        &self,
        daemon_id: stoa_domain::DaemonId,
        credential: &str,
        pane_id: stoa_domain::PaneId,
        request: &stoa_protocol::DaemonPaneReadRequest,
    ) -> DaemonResult<()> {
        let response = self
            .client
            .post(self.endpoint(&format!("api/daemons/{daemon_id}/panes/{pane_id}/read"))?)
            .bearer_auth(credential)
            .json(request)
            .send()
            .await?;
        decode(response).await
    }

    pub async fn close_pane(
        &self,
        daemon_id: stoa_domain::DaemonId,
        credential: &str,
        pane_id: stoa_domain::PaneId,
        request: &stoa_protocol::StoredDaemonClose,
    ) -> DaemonResult<DaemonPaneCloseResponse> {
        let response = self
            .client
            .post(self.endpoint(&format!("api/daemons/{daemon_id}/panes/{pane_id}/close"))?)
            .bearer_auth(credential)
            .json(request)
            .send()
            .await?;
        decode(response).await
    }

    pub async fn closed_items(
        &self,
        daemon_id: stoa_domain::DaemonId,
        credential: &str,
    ) -> DaemonResult<Vec<stoa_protocol::StoredDaemonClosedItem>> {
        let response = self
            .client
            .get(self.endpoint(&format!("api/daemons/{daemon_id}/closed-items"))?)
            .bearer_auth(credential)
            .send()
            .await?;
        decode(response).await
    }

    pub async fn restore_closed_item(
        &self,
        daemon_id: stoa_domain::DaemonId,
        credential: &str,
        item_id: Uuid,
        request: &DaemonClosedItemRestoreRequest,
    ) -> DaemonResult<DaemonClosedItemRestoreResponse> {
        let response = self
            .client
            .post(self.endpoint(&format!(
                "api/daemons/{daemon_id}/closed-items/{item_id}/restore"
            ))?)
            .bearer_auth(credential)
            .json(request)
            .send()
            .await?;
        decode(response).await
    }

    pub async fn poll_install(
        &self,
        id: Uuid,
        polling_secret: &str,
    ) -> DaemonResult<InstallSessionPollResponse> {
        let response = self
            .client
            .post(self.endpoint(&format!("api/install-sessions/{id}/poll"))?)
            .json(&InstallSessionPollRequest {
                polling_secret: polling_secret.into(),
            })
            .send()
            .await?;
        decode(response).await
    }

    pub async fn metadata_work(
        &self,
        daemon: stoa_domain::DaemonId,
        credential: &str,
    ) -> DaemonResult<Vec<stoa_protocol::StoredMetadataWork>> {
        decode(
            self.client
                .get(self.endpoint(&format!("api/daemons/{daemon}/identities"))?)
                .bearer_auth(credential)
                .send()
                .await?,
        )
        .await
    }

    pub async fn complete_metadata(
        &self,
        daemon: stoa_domain::DaemonId,
        credential: &str,
        result: &stoa_protocol::MetadataWrite,
    ) -> DaemonResult<()> {
        let response = self
            .client
            .post(self.endpoint(&format!("api/daemons/{daemon}/identities"))?)
            .bearer_auth(credential)
            .json(result)
            .send()
            .await?;
        if !response.status().is_success() {
            return Err(DaemonError::configuration("metadata result rejected"));
        }
        Ok(())
    }

    pub(crate) async fn native_identity(
        &self,
        daemon: stoa_domain::DaemonId,
        credential: &str,
        pane: stoa_domain::PaneId,
        update: &stoa_protocol::NativeIdentityWrite,
    ) -> DaemonResult<bool> {
        let response = self
            .client
            .post(self.endpoint(&format!("api/daemons/{daemon}/identities/{pane}/native"))?)
            .bearer_auth(credential)
            .json(update)
            .send()
            .await?;
        if response.status() == reqwest::StatusCode::CONFLICT {
            return Ok(false);
        }
        response.error_for_status()?;
        Ok(true)
    }

    fn endpoint(&self, path: &str) -> DaemonResult<Url> {
        Ok(self.base_url.join(path)?)
    }
}

async fn decode<T: serde::de::DeserializeOwned>(response: reqwest::Response) -> DaemonResult<T> {
    let status = response.status();
    if !status.is_success() {
        let body = response.bytes().await?;
        if let Ok(error) = serde_json::from_slice::<ErrorResponse>(&body) {
            return Err(DaemonError::ServerResponse(error));
        }
        return Err(DaemonError::installation(format!(
            "server returned {status}: {}",
            String::from_utf8_lossy(&body),
        )));
    }
    Ok(response.json().await?)
}

pub(crate) fn hostname() -> String {
    if let Some(hostname) = crate::env::env_hostname() {
        return hostname;
    }
    #[cfg(target_os = "macos")]
    if let Some(hostname) = command_hostname("scutil", &["--get", "ComputerName"]) {
        return hostname;
    }
    command_hostname("hostname", &[]).unwrap_or_else(|| "Unknown host".into())
}

fn command_hostname(program: &str, arguments: &[&str]) -> Option<String> {
    let output = crate::process::command(program)
        .args(arguments)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    String::from_utf8(output.stdout)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}
