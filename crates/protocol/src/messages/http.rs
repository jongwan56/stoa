//! HTTP request and response bodies outside the shared state: login, Daemon installation,
//! Terminal routes, errors, and the Web's version, closed item, client installation and Host
//! requests.
use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use stoa_domain::{DaemonId, Name, PaneId};
use uuid::Uuid;

use super::{
    AgentNotificationMode, DaemonHostVersion, DaemonMaintenanceAction, DaemonMaintenanceState,
};
use crate::{HostAgentsAction, HostJobsAction};

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TerminalRouteRequest {
    pub attachment_id: Uuid,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct TerminalLoopbackRoute {
    pub url: String,
    pub ticket: String,
    pub expires_at: u64,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
/// The direct routes a Terminal attachment may try besides the `/ws/terminals` relay.
pub struct TerminalRouteDescriptor {
    pub loopback: Option<TerminalLoopbackRoute>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AuthStatus {
    pub authenticated: bool,
    /// The registered device asking.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device: Option<AccessDevice>,
}

/// `GET /api/app-handoff`: how a browser page of this Server hands a link to the apps of the
/// distribution the Server was built for, and never to another distribution's
/// (`docs/security.md#handing-links-to-the-apps`).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AppHandoff {
    /// The origin whose links the Android app opens as verified App Links. Android receives an
    /// invitation as `<appLinkOrigin>/invite#<invitation link>`.
    pub app_link_origin: String,
    /// The URL scheme the Desktop and Android apps register: the Desktop receives invitations and
    /// both receive Pane links as `<urlScheme>://...`.
    pub url_scheme: String,
}

/// The cookies of one Server, named by the scheme of its public URL. A browser keeps a `Secure`
/// cookie only from what it counts as a secure origin, and WebKit does not count plain-HTTP
/// loopback as one. So a Server on plain HTTP, which it serves only on a loopback address or a
/// `localhost` name, sets its cookies without `Secure` or the `__Host-` prefix that requires it
/// (`stoa_session`); every other Server uses `Secure` `__Host-` cookies (`__Host-stoa_session`).
/// Each Server and its clients read only that Server's names.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SessionCookie {
    Secure,
    LoopbackHttp,
}

impl SessionCookie {
    /// Both names, which no other cookie on a Stoa origin may use.
    pub const NAMES: [&'static str; 2] = [Self::Secure.name(), Self::LoopbackHttp.name()];

    /// The session cookie of the Server at `public_url`.
    pub fn of(public_url: &url::Url) -> Self {
        if public_url.scheme() == "http" {
            Self::LoopbackHttp
        } else {
            Self::Secure
        }
    }

    /// The device session cookie.
    pub const fn name(self) -> &'static str {
        match self {
            Self::Secure => "__Host-stoa_session",
            Self::LoopbackHttp => "stoa_session",
        }
    }

    /// The guest cookie of the share link `share_id`.
    pub fn share_name(self, share_id: uuid::Uuid) -> String {
        match self {
            Self::Secure => format!("__Host-stoa_share_{share_id}"),
            Self::LoopbackHttp => format!("stoa_share_{share_id}"),
        }
    }

    pub const fn secure(self) -> bool {
        matches!(self, Self::Secure)
    }
}

/// A `daemon` invite lets a device use one Daemon; a `device` invite adds a device to the
/// inviter's own devices, which use the same Daemons.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum AccessInviteKind {
    Daemon,
    Device,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AccessInviteRequest {
    pub kind: AccessInviteKind,
    /// The Web Host invitation's durable issuance ID, also used as its invitation ID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intent_id: Option<Uuid>,
    /// A separate random issuance token. It never goes in the invite link.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issue_token: Option<String>,
    pub verifier: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ring: Option<String>,
    /// The Hosts whose key material is in a device invitation's opaque ring.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ring_host_ids: Option<Vec<DaemonId>>,
    /// The Daemon a `daemon` invite opens.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub daemon_id: Option<DaemonId>,
}

/// A one-time invitation. `url` opens the Server's registration page with the code.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AccessInvite {
    pub invite_id: Uuid,
    pub code: String,
    pub url: String,
    pub expires_at: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AccessRedeemRequest {
    pub code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub redeem_proof: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub intent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub encryption_key: Option<String>,
    pub device_name: String,
    /// Keep this device registered. Otherwise its access ends with the browser window or two
    /// idle hours.
    #[serde(default)]
    pub remember: bool,
    /// The name of the person a Host invitation brings in. A new person must give one; the Server
    /// answers `person_name_required` without using the invitation otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub person_name: Option<String>,
}

/// `POST /api/access/invites/preview`: what an invitation does, before the device uses it. It
/// carries the invitation's verifier, `SHA-256(redeemProof)`, which only the link (or the Server's
/// own record) gives and which can never redeem the invitation, so a captured preview is no use.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AccessInvitePreviewRequest {
    pub code: String,
    pub verifier: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AccessInvitePreview {
    /// `device` adds the device to the inviting person's devices; `daemon` shares a Host.
    pub kind: AccessInviteKind,
    /// The inviting person's name: for a `device` invitation, the person the device joins; for a
    /// `daemon` invitation a device made, who shares the Host. A Host's own invitation has none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub person_name: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AccessRedeemResult {
    pub device_id: Uuid,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pairing: Option<crate::RedeemedPairing>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ring: Option<String>,
    /// Every Daemon the device may use now.
    pub daemon_ids: Vec<DaemonId>,
    /// An already registered device joined the inviter's person with a device invitation.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub joined: bool,
    /// The name of the person the device belongs to now, if they have one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub person_name: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum AccessDeviceKind {
    Device,
    Temporary,
}

/// A device that may use a Daemon.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AccessDevice {
    pub id: Uuid,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encryption_key: Option<String>,
    pub name: String,
    pub kind: AccessDeviceKind,
    pub created_at: String,
    pub last_active_at: String,
    /// The device asking.
    pub current: bool,
    /// One of the asking device's own devices.
    pub own: bool,
    /// Gets every Agent notification of its Daemons, not only for its person's requests.
    #[serde(default)]
    pub notify_all: bool,
    /// The display name of the person the device belongs to, if they gave one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub person_name: Option<String>,
    /// The default for a new Agent Pane, shared by the asking person's devices.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_notification_default: Option<AgentNotificationDefault>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AgentNotificationDefault {
    pub mode: crate::AgentNotificationMode,
    pub revision: i64,
}

/// Changes the asking device: its name, whether it gets every Agent notification, or the display
/// name or new Agent Pane notification default of its person.
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AccessDeviceUpdate {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notify_all: Option<bool>,
    /// The person's display name; only a remembered device may set it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub person_name: Option<String>,
    /// The new mode and the revision it was edited against.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_notification_default: Option<AgentNotificationDefault>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AccessDeviceList {
    pub devices: Vec<AccessDevice>,
}

/// Web sends this when the person actually uses the device, at most every few minutes. Devices
/// that go unused lapse. `paneId` names the Agent Pane they just asked for work, whose
/// notifications then go to their devices.
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AccessActivity {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane_id: Option<PaneId>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct InstallSessionRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hostname: Option<String>,
    pub platform: String,
    pub architecture: String,
    pub daemon_version: String,
    pub existing_daemon_id: Option<DaemonId>,
    /// The one-time code an empty Server wants for its first Host under approval
    /// (`setup_code_required`); a Daemon sends it only when the person gave one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup_code: Option<String>,
    /// `SHA-256(redeemProof)` of the secret in the approval link the install prints. A new Host that
    /// waits for approval must send it: it is approved only with the proof, and the approval pairs
    /// the approving device.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verifier: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct InstallSessionCreated {
    pub session_id: Uuid,
    pub polling_secret: String,
    /// Only relinks use these for approval; the installer requires both on every response.
    pub user_code: String,
    pub verification_url: String,
    pub interval_seconds: u16,
    pub expires_at: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct InstallSessionPollRequest {
    pub polling_secret: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum InstallSessionPollResponse {
    Pending,
    Approved {
        daemon_id: DaemonId,
        credential: String,
        name: Name,
        /// The device that approved the Host from its link, which pairs with it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pairing: Option<InstallPairing>,
    },
    Denied,
    Expired,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct InstallSessionSummary {
    pub user_code: String,
    pub hostname: String,
    pub platform: String,
    pub architecture: String,
    pub daemon_version: String,
    pub expires_at: String,
    /// The Host a relink returns to, or null for a new Host waiting for approval.
    pub existing_daemon_id: Option<DaemonId>,
}

/// The device that approved a new Host from its link, and the pairing it started.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct InstallPairing {
    pub invite_id: Uuid,
    pub device_id: Uuid,
    pub device_name: String,
}

/// `POST /api/install-sessions/{code}/approve` for a new Host whose install sent a verifier.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct InstallApprovalRequest {
    pub redeem_proof: String,
    /// The pairing the approving device starts; the same one again returns the same result.
    pub invite_id: Uuid,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct InstallApproval {
    /// The pairing to confirm with the new Host, when it was approved from its link.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pairing: Option<crate::RedeemedPairing>,
}

/// What one of a person's devices sends another directly: a sibling confirmation, or a sibling's
/// delivery of one Host (`docs/architecture/e2e.md#verified-siblings`).
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum DeviceMessageKind {
    /// `{link, encryptionKey, mac}` confirming the sender with an Add a device link's secret.
    Link,
    /// A ring of one Host sealed for the recipient with the two devices' keys.
    Ring,
}

/// `POST /api/access/device-messages`: a message to another remembered device of the same person.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DeviceMessageRequest {
    /// Made by the sender; sending the same message again is accepted once more.
    pub id: Uuid,
    pub to: Uuid,
    pub kind: DeviceMessageKind,
    pub body: String,
    /// The Host a ring carries.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub daemon_id: Option<DaemonId>,
}

/// A message waiting for this device, with the sender the Server attaches.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DeviceMessage {
    pub id: Uuid,
    pub from: Uuid,
    pub kind: DeviceMessageKind,
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub daemon_id: Option<DaemonId>,
}

/// `GET /api/access/device-messages`.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DeviceMessageList {
    pub messages: Vec<DeviceMessage>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ErrorResponse {
    pub code: String,
    pub message: String,
}

/// A Workspace, Tab or Pane the owner closed and can restore: `GET /api/closed-items`.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ClosedItemSummary {
    pub id: String,
    pub daemon_id: DaemonId,
    pub kind: ClosedItemKind,
    pub name: String,
    pub workspace_name: String,
    pub host_name: Option<String>,
    /// The Tab a closed Pane was in.
    pub tab_name: Option<String>,
    /// How many Tabs a closed Workspace held; 1 for a Tab or a Pane.
    pub tab_count: i64,
    pub pane_count: i64,
    /// The Pane a Pane item closed, or the only Pane of a closed Tab.
    pub pane: Option<ClosedPaneSummary>,
    /// The item's AI description when it was closed.
    pub description: Option<String>,
    /// The Tabs and Panes the item held besides itself, which a search also reads.
    pub parts: Vec<ClosedPartSummary>,
    /// The working directories, repositories and files of its Panes.
    pub paths: Vec<String>,
    pub closed_at: String,
}

/// A Tab or Pane inside a closed item.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ClosedPartSummary {
    pub name: String,
    pub description: Option<String>,
}

/// What a closed Pane held, as far as a list row shows it.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ClosedPaneSummary {
    pub kind: ClosedPaneKind,
    /// The agent of an Agent, a Subagent or a new Agent draft.
    pub provider: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum ClosedPaneKind {
    Agent,
    Subagent,
    Terminal,
    Git,
    Browser,
    /// A file a work Pane shows.
    File,
    /// A work Pane's file explorer.
    Files,
    /// A fork draft that has not started its agent.
    Fork,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum ClosedItemKind {
    Workspace,
    Tab,
    Pane,
}

/// `POST /api/identities`: the rename was stored.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct IdentityRenameReceipt {
    pub ok: bool,
}

/// `POST /api/client-installations`: an installed app's push registration. Only `android`
/// installations with the `fcm` provider register.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ClientInstallationRequest {
    pub installation_id: Uuid,
    pub platform: String,
    pub shell_version: String,
    pub push_provider: String,
    pub token: String,
}

/// The answer to registering or revoking a client installation.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ClientInstallationReceipt {
    pub installation_id: Uuid,
    pub status: ClientInstallationStatus,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum ClientInstallationStatus {
    Registered,
    Revoked,
}

/// `POST /api/daemons/{id}/preview`: opens a temporary authenticated browser preview origin for a
/// loopback HTTP URL on that Host.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostPreviewOpenRequest {
    pub url: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub embedded: bool,
    /// A top-level document in a native Browser Pane owns a revocable lease.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub native_pane: bool,
}

/// The preview session `POST /api/daemons/{id}/preview` created. Opening `url` in a browser tab
/// exchanges its one-time fragment grant for an isolated preview cookie and navigates to the Host's
/// loopback path.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HostPreviewSession {
    pub id: Uuid,
    pub url: String,
    pub origin: String,
    pub address: String,
}

/// `POST /api/panes/{id}/agent-outcome`: the user is done with the Agent Pane's finished, failed or
/// interrupted turn `completion_key`, or takes that back. Handling also reads it. The Server answers with the
/// Pane's new status, and `409` once a newer turn replaced that one.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentOutcomeHandle {
    pub completion_key: String,
    pub handled: bool,
}

/// `POST /api/panes/{id}/agent-outcome/read`: marks the Agent Pane's finished, failed or
/// interrupted turn `completion_key` read or unread for the requesting person. Marking read also
/// recalls that person's notifications for the Pane; marking unread clears `handled` without
/// sending new OS notifications. Answers with the Pane's personalized status, or `409` once a
/// newer turn replaced that one.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentOutcomeRead {
    pub completion_key: String,
    pub read: bool,
}

/// `POST /api/panes/{id}/notifications` and `POST /api/daemons/{id}/agent-panes/{pane_id}/notifications`:
/// changes which notifications a Root Agent Pane delivers to Desktop and Android devices.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentPaneNotificationsUpdate {
    pub notifications: AgentNotificationMode,
}

/// The fields of a sealed `hostAgents` Host request.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields)]
pub struct HostAgentsRequest {
    pub action: HostAgentsAction,
}

/// The fields of a sealed `hostJobs` Host request.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields)]
pub struct HostJobsRequest {
    pub action: HostJobsAction,
}

/// The fields of a sealed `conversation` Host request: the requesting person's Stoa conversation
/// on that Host.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields)]
pub struct ConversationRequest {
    pub action: crate::ConversationAction,
}

/// `POST /api/daemons/{id}/maintenance`; the Server picks the release an upgrade installs.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DaemonMaintenanceRequest {
    pub action: DaemonMaintenanceAction,
}

/// A Daemon's maintenance operation as clients see it: the answer to starting one, and each
/// Daemon's latest in `Versions`.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DaemonMaintenance<S = crate::Sealed> {
    pub operation_id: Uuid,
    pub action: DaemonMaintenanceAction,
    pub state: DaemonMaintenanceState,
    /// `requested`, `complete`, `versionMismatch`, `reconnecting`, `timedOut`, or the phase the
    /// Daemon reported.
    pub phase: String,
    pub detail: Option<S>,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<crate::MaintenanceErrorCode>,
    pub target_version: Option<String>,
    pub started_at: u64,
    pub updated_at: u64,
}

/// `GET /api/versions`: the running builds, the newest releases and every Host's Daemon.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct Versions<S = crate::Sealed> {
    pub server: BuildVersion,
    pub web: Option<BuildVersion>,
    pub latest_daemon: Option<ReleaseVersion>,
    /// Newest published Android app release. Clients compare apps with `Releases` instead.
    pub latest_android: Option<ReleaseVersion>,
    pub daemons: HashMap<DaemonId, DaemonVersion<S>>,
}

/// The version and commit of a running build.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct BuildVersion {
    pub version: String,
    pub commit: Option<String>,
    /// For the Web: a hash of what the build serves. Two releases with the same fingerprint
    /// serve the same Web, whatever their version and commit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
}

/// The newest published release and when it was collected (Unix seconds).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ReleaseVersion {
    pub version: Option<String>,
    pub checked_at: u64,
}

/// `GET /api/releases`, public: the newest downloadable file of each product and platform. A
/// Server without release files of its own lists those of its `STOA_RELEASES_URL` Server.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct Releases {
    /// When the files were last compared with the published releases (Unix seconds); `None`
    /// when the Server knows of no files.
    pub checked_at: Option<u64>,
    pub downloads: Vec<ReleaseDownload>,
}

/// One downloadable release file.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ReleaseDownload {
    pub product: ReleaseProduct,
    pub platform: ReleasePlatform,
    pub version: String,
    /// File name, also the name a saved download gets.
    pub name: String,
    pub size: u64,
    /// Lowercase hexadecimal SHA-256 of the file.
    pub sha256: String,
    /// Absolute URL that serves the newest file of this product and platform.
    pub url: String,
    /// The signed package an installed Desktop app of this platform updates itself with, from
    /// the same release; absent when that release carries none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub update: Option<ReleaseUpdate>,
    /// For a Daemon: the release's signed manifest of this platform, which names the file's
    /// version, commit, size and SHA-256. An installed Daemon upgrades only to a file whose
    /// manifest its own release key signed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manifest: Option<SignedManifest>,
}

/// A Daemon release manifest and its signature, as the release publishes them.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct SignedManifest {
    /// The manifest exactly as signed.
    pub text: String,
    /// The base64 Ed25519 signature: the release's `.sig` file.
    pub signature: String,
}

/// A Desktop update package: the macOS `.app.tar.gz` or the Windows installer, as the Tauri
/// updater downloads it.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ReleaseUpdate {
    /// Absolute URL that serves the package.
    pub url: String,
    /// The updater signature: the base64 `.sig` file the release carries beside the package.
    pub signature: String,
}

/// `GET /api/releases/desktop/{platform}/update?current=<version>`, public: what the Tauri
/// updater installs. The Server answers `204 No Content` when it has nothing newer.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct DesktopUpdate {
    pub version: String,
    pub url: String,
    pub signature: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum ReleaseProduct {
    Daemon,
    Desktop,
    Android,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "kebab-case")]
pub enum ReleasePlatform {
    MacosArm64,
    MacosX64,
    LinuxArm64,
    LinuxX64,
    WindowsX64,
    Android,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DaemonVersion<S = crate::Sealed> {
    /// The connected Daemon's version; null while it is not connected.
    pub version: Option<String>,
    pub update: DaemonUpdateState,
    pub maintenance: Option<DaemonMaintenance<S>>,
    pub activity: DaemonActivity,
    /// Host processes as the connected Daemon reported them; empty while it is not connected.
    pub hosts: Vec<DaemonHostVersion>,
}

/// How a Daemon's version compares with the newest release. `unknown` means a version or the
/// release is missing or not semver.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum DaemonUpdateState {
    Available,
    Current,
    Ahead,
    Unknown,
}

/// The Host's running Root Agents and its Terminal Panes, which a maintenance confirmation names.
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DaemonActivity {
    pub active_agents: u32,
    pub terminals: u32,
}
