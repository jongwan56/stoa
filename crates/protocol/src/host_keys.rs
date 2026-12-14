use serde::{Deserialize, Serialize};
use stoa_domain::{DaemonId, PaneId};
use uuid::Uuid;

use crate::Sealed;

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HostIdentityKey {
    pub identity_key: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DeviceEncryptionKey {
    pub intent_id: Uuid,
    pub encryption_key: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum KeyGenerationState {
    Prepared,
    Active,
    Retiring,
    Retired,
    Abandoned,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct KeyGenerationStatement {
    pub g: u32,
    #[serde(with = "decimal_u64")]
    #[cfg_attr(feature = "schema", schemars(with = "String"))]
    pub removal_revision: u64,
    pub previous_active: u32,
    pub commitment: String,
    pub signature: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HostKeyGeneration {
    #[serde(flatten)]
    pub statement: KeyGenerationStatement,
    pub state: KeyGenerationState,
    pub envelope: Option<String>,
    pub envelope_source: Option<EnvelopeSource>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "lowercase")]
pub enum EnvelopeSource {
    Pair,
    Introduce,
    #[serde(rename = "self")]
    SelfIssued,
}

impl EnvelopeSource {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pair => "pair",
            Self::Introduce => "introduce",
            Self::SelfIssued => "self",
        }
    }
}

impl TryFrom<&str> for EnvelopeSource {
    type Error = &'static str;

    fn try_from(value: &str) -> Result<Self, Self::Error> {
        match value {
            "pair" => Ok(Self::Pair),
            "introduce" => Ok(Self::Introduce),
            "self" => Ok(Self::SelfIssued),
            _ => Err("invalid Host key envelope source"),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HostKeyView {
    pub identity_key: Option<String>,
    pub rotation_pending: bool,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub generation_floor: u32,
    pub keys_missing: bool,
    pub generations: Vec<HostKeyGeneration>,
}

fn is_zero(value: &u32) -> bool {
    *value == 0
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct KeyRecipient {
    pub device_id: Uuid,
    pub encryption_key: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HostRemoval {
    #[serde(with = "decimal_u64")]
    #[cfg_attr(feature = "schema", schemars(with = "String"))]
    pub removal_revision: u64,
    pub device_ids: Vec<Uuid>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HostRemovalAck {
    #[serde(with = "decimal_u64")]
    #[cfg_attr(feature = "schema", schemars(with = "String"))]
    pub removal_revision: u64,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AndroidNoticeEnvelope {
    pub installation_id: Uuid,
    pub sealed_key: String,
    pub sealed: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentNotice {
    pub pane_id: stoa_domain::PaneId,
    pub event_key: String,
    pub stream_epoch: Uuid,
    #[serde(with = "decimal_u64")]
    #[cfg_attr(feature = "schema", schemars(with = "String"))]
    pub runtime_sequence: u64,
    pub host: Sealed,
    pub android: Vec<AndroidNoticeEnvelope>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct NoticeLocation {
    pub workspace: NoticeLabel,
    /// Zero-based position among this Host's Workspaces.
    pub workspace_position: u32,
    pub tab: NoticeLabel,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_tab_pane_id: Option<stoa_domain::PaneId>,
    pub pane: crate::StoredIdentity,
    pub host_profile: Option<Sealed>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct NoticeLabel {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub forked: bool,
    pub name: Option<Sealed>,
    pub title: Option<Sealed>,
    pub manual_title: Option<Sealed>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum KeyResetState {
    Pending,
    Denied,
    Expired,
    Superseded,
    Completed,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct KeyResetRequest {
    pub reset_id: Uuid,
    pub identity_key: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct KeyResetView {
    pub reset_id: Uuid,
    pub state: KeyResetState,
    pub workspace_count: u32,
    pub closed_item_count: u32,
    pub next_generation: u32,
}

/// Registry name and opaque row address issued by the Server. The Daemon returns these
/// unchanged after opening and resealing the associated value.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostSealedAddress {
    pub site: String,
    pub row: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HostSealedRecord {
    pub address: HostSealedAddress,
    pub sealed: Sealed,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tag_basis: Option<SealedTagBasis>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SealedTagBasis {
    Session,
    Subagent { parent_pane_id: stoa_domain::PaneId },
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HostSealedUpdate {
    pub address: HostSealedAddress,
    pub previous: Sealed,
    pub sealed: Sealed,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tag: Option<crate::SealedTag>,
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum HostRpcKind {
    GitQuery,
    HostAgents,
    HostJobs,
    SearchAgents,
    SearchClosedItems,
    Conversation,
    PreviewAddress,
    OpenTerminalWebRtc,
    PreparePane,
    CaptureClosedContexts,
    AgentServers,
}

impl HostRpcKind {
    pub const fn name(self) -> &'static str {
        match self {
            Self::GitQuery => "gitQuery",
            Self::HostAgents => "hostAgents",
            Self::HostJobs => "hostJobs",
            Self::SearchAgents => "searchAgents",
            Self::SearchClosedItems => "searchClosedItems",
            Self::Conversation => "conversation",
            Self::PreviewAddress => "previewAddress",
            Self::OpenTerminalWebRtc => "openTerminalWebRtc",
            Self::PreparePane => "preparePane",
            Self::AgentServers => "agentServers",
            Self::CaptureClosedContexts => "captureClosedContexts",
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostRpcRequest {
    pub request_id: Uuid,
    pub kind: HostRpcKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane_id: Option<PaneId>,
    pub sealed: Sealed,
}

/// Authorization facts for a sealed preview address. The address itself is never visible here.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PreviewAddressPolicy {
    pub files: bool,
    pub gateway_host: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostRpcResult<S = Sealed> {
    pub request_id: Uuid,
    pub sealed: S,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct KeyRecipients {
    pub devices: Vec<KeyRecipient>,
    #[serde(with = "decimal_u64")]
    #[cfg_attr(feature = "schema", schemars(with = "String"))]
    pub removal_revision: u64,
    pub removals: Vec<HostRemoval>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HostKeyState {
    #[serde(flatten)]
    pub view: HostKeyView,
    #[serde(flatten)]
    pub recipients: KeyRecipients,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct RecipientEnvelope {
    pub device_id: Uuid,
    pub encryption_key: String,
    pub envelope: String,
    pub source: EnvelopeSource,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct PrepareKeyGeneration {
    #[serde(flatten)]
    pub statement: KeyGenerationStatement,
    pub envelopes: Vec<RecipientEnvelope>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct PublishRecipientEnvelope {
    #[serde(with = "decimal_u64")]
    #[cfg_attr(feature = "schema", schemars(with = "String"))]
    pub removal_revision: u64,
    pub envelope: RecipientEnvelope,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct SelfKeyEnvelope {
    pub intent_id: Uuid,
    pub g: u32,
    pub envelope: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DaemonKeyInvitation {
    pub verifier: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct PairHello {
    pub invite_id: Uuid,
    pub device_id: Uuid,
    pub encryption_key: String,
    pub nonce_d: String,
    pub mac_d: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct PendingPairHello {
    #[serde(with = "decimal_u64")]
    #[cfg_attr(feature = "schema", schemars(with = "String"))]
    pub removal_revision: u64,
    #[serde(flatten)]
    pub hello: PairHello,
    pub expires_at: u64,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct PairHelloRequest {
    pub intent_id: Uuid,
    #[serde(flatten)]
    pub hello: PairHello,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub refresh_after: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct PairGeneration {
    #[serde(flatten)]
    pub statement: KeyGenerationStatement,
    pub envelope: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct PairAccept {
    pub invite_id: Uuid,
    pub device_id: Uuid,
    #[serde(with = "decimal_u64")]
    #[cfg_attr(feature = "schema", schemars(with = "String"))]
    pub removal_revision: u64,
    pub nonce_h: String,
    pub identity_key: String,
    pub generations: Vec<PairGeneration>,
    pub mac_h: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct RedeemedPairing {
    pub invite_id: Uuid,
    pub daemon_id: DaemonId,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HostDeliveryRequest {
    pub intent_id: Uuid,
    pub sealed: Sealed,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HostDelivery {
    pub id: Uuid,
    pub bundle_id: Uuid,
    pub device_id: Uuid,
    #[serde(with = "decimal_u64")]
    #[cfg_attr(feature = "schema", schemars(with = "String"))]
    pub removal_revision: u64,
    pub sealed: Sealed,
}

mod decimal_u64 {
    use serde::{Deserialize, Deserializer, Serializer, de::Error};

    pub fn serialize<S: Serializer>(value: &u64, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&value.to_string())
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u64, D::Error> {
        let value = String::deserialize(deserializer)?;
        let parsed: u64 = value.parse().map_err(D::Error::custom)?;
        if parsed.to_string() != value {
            return Err(D::Error::custom("expected a canonical decimal u64"));
        }
        Ok(parsed)
    }
}
