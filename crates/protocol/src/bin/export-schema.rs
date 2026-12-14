use std::{env, fs, path::PathBuf};

use schemars::{JsonSchema, Schema, schema_for};
use serde::Serialize;
use stoa_protocol::{
    AccessActivity, AccessDeviceList, AccessDeviceUpdate, AccessInvite, AccessInviteRequest,
    AccessRedeemRequest, AccessRedeemResult, AgentClientMessage, AgentDaemonMessage,
    AgentOutcomeHandle, AgentOutcomeRead, AgentPaneNotificationsUpdate, AgentRelayMessage,
    AgentSearchRequest, AgentSearchResult, AppHandoff, AuthStatus, BootstrapSnapshot,
    ClientInstallationReceipt, ClientInstallationRequest, ClientMessage, ClosedItemSearchRequest,
    ClosedItemSearchResult, ClosedItemSummary, ConversationEvent, ConversationRequest,
    ConversationState, DaemonMaintenance, DaemonMaintenanceRequest, DaemonMessage,
    DaemonServerMessage, ErrorResponse, GitQueryRequest, HostAgentInventory, HostAgentsRequest,
    HostJobsRequest, HostJobsResponse, HostPreviewOpenRequest, HostPreviewSession, IdentityRename,
    IdentityRenameReceipt, IdentityView, InstallSessionPollResponse, InstallSessionSummary,
    MutationReceipt, MutationRequest, PaneShareCreateRequest, PaneShareCreated, PaneShareList,
    PreviewAddress, Releases, SavePreviewAddress, ServerMessage, ShareForkOpened, ShareOpenRequest,
    ShareOpenResult, ShareView, TerminalRouteDescriptor, TerminalRouteRequest, Versions,
};

/// Every other HTTP request and response body Web sends or reads. Web casts them without a
/// validator; bodies with a root of their own (bootstrap, mutation, Agent route, Git result) are
/// not repeated.
#[derive(JsonSchema)]
#[serde(untagged)]
#[expect(dead_code)]
enum HttpApiBody {
    HostKeyView(stoa_protocol::HostKeyView),
    KeyResetView(stoa_protocol::KeyResetView),
    HostRpcRequest(stoa_protocol::HostRpcRequest),
    HostRpcResult(stoa_protocol::HostRpcResult),
    DeviceEncryptionKey(stoa_protocol::DeviceEncryptionKey),
    SelfKeyEnvelope(stoa_protocol::SelfKeyEnvelope),
    PairHello(stoa_protocol::PairHelloRequest),
    PairAccept(stoa_protocol::PairAccept),
    HostDeliveryRequest(stoa_protocol::HostDeliveryRequest),
    AccessActivity(AccessActivity),
    AccessDeviceList(AccessDeviceList),
    AccessDeviceUpdate(AccessDeviceUpdate),
    AccessInvite(AccessInvite),
    AccessInviteRequest(AccessInviteRequest),
    AccessRedeemRequest(AccessRedeemRequest),
    AccessRedeemResult(AccessRedeemResult),
    AgentOutcomeHandle(AgentOutcomeHandle),
    AgentOutcomeRead(AgentOutcomeRead),
    AgentPaneNotificationsUpdate(AgentPaneNotificationsUpdate),
    AgentSearchRequest(AgentSearchRequest),
    AgentSearchResult(AgentSearchResult),
    AppHandoff(AppHandoff),
    AuthStatus(AuthStatus),
    ClientInstallationReceipt(ClientInstallationReceipt),
    ClientInstallationRequest(ClientInstallationRequest),
    ClosedItemSearchRequest(ClosedItemSearchRequest),
    ClosedItemSearchResult(ClosedItemSearchResult),
    ClosedItemSummary(ClosedItemSummary),
    StoredClosedItem(stoa_protocol::StoredClosedItem),
    DaemonMaintenance(DaemonMaintenance),
    DaemonMaintenanceRequest(DaemonMaintenanceRequest),
    ErrorResponse(ErrorResponse),
    HostAgentInventory(HostAgentInventory),
    HostAgentsRequest(HostAgentsRequest),
    HostJobsRequest(HostJobsRequest),
    GitQueryRequest(GitQueryRequest),
    ConversationRequest(ConversationRequest),
    ConversationState(ConversationState),
    ConversationEvent(ConversationEvent),
    HostJobsResponse(HostJobsResponse),
    HostPreviewOpenRequest(HostPreviewOpenRequest),
    HostPreviewSession(HostPreviewSession),
    PreviewAddress(PreviewAddress),
    SavePreviewAddress(SavePreviewAddress),
    IdentityRename(IdentityRename),
    IdentityRenameReceipt(IdentityRenameReceipt),
    IdentityView(IdentityView),
    StoredIdentityView(stoa_protocol::StoredIdentityView),
    StoredBootstrap(stoa_protocol::StoredBootstrap),
    // The answer to denying an install session.
    InstallSessionPollResponse(InstallSessionPollResponse),
    InstallSessionSummary(InstallSessionSummary),
    InstallApprovalRequest(stoa_protocol::InstallApprovalRequest),
    AccessInvitePreviewRequest(stoa_protocol::AccessInvitePreviewRequest),
    AccessInvitePreview(stoa_protocol::AccessInvitePreview),
    InstallApproval(stoa_protocol::InstallApproval),
    DeviceMessageRequest(stoa_protocol::DeviceMessageRequest),
    DeviceMessageList(stoa_protocol::DeviceMessageList),
    MutationReceipt(MutationReceipt),
    PaneShareCreateRequest(PaneShareCreateRequest),
    PaneShareCreated(PaneShareCreated),
    PaneShareList(PaneShareList),
    Releases(Releases),
    ShareForkOpened(ShareForkOpened),
    ShareOpenRequest(ShareOpenRequest),
    ShareOpenResult(ShareOpenResult),
    ShareView(ShareView),
    TerminalRouteDescriptor(TerminalRouteDescriptor),
    TerminalRouteRequest(TerminalRouteRequest),
    Versions(Versions),
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let output = env::args_os()
        .nth(1)
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("schemas/protocol"));
    fs::create_dir_all(&output)?;
    fs::write(
        output.join("protocol-major.json"),
        format!("{}\n", stoa_protocol::PROTOCOL_MAJOR),
    )?;

    write_schema::<stoa_protocol::GitResult>(&output, "v3-git-result.schema.json")?;
    write_schema::<stoa_protocol::AgentDirectRoute>(&output, "v3-agent-direct-route.schema.json")?;
    write_schema::<stoa_protocol::AgentDirectAuth>(&output, "v3-agent-direct-auth.schema.json")?;
    write_schema::<ClientMessage>(&output, "v3-client-message.schema.json")?;
    write_schema::<ServerMessage>(&output, "v3-server-message.schema.json")?;
    write_schema::<DaemonMessage>(&output, "v3-daemon-message.schema.json")?;
    write_schema::<DaemonServerMessage>(&output, "v3-daemon-server-message.schema.json")?;
    write_schema::<BootstrapSnapshot>(&output, "v3-bootstrap.schema.json")?;
    write_schema::<MutationRequest>(&output, "v3-mutation.schema.json")?;
    let mut stored_mutation = schema_for!(stoa_protocol::StoredMutationRequest);
    stored_mutation.insert("title".into(), "StoredMutationRequest".into());
    write_root_schema(&output, "v3-stored-mutation.schema.json", stored_mutation)?;
    write_schema::<AgentClientMessage>(&output, "v3-agent-client-message.schema.json")?;
    write_schema::<AgentDaemonMessage>(&output, "v3-agent-daemon-message.schema.json")?;
    write_schema::<AgentRelayMessage>(&output, "v3-agent-relay-message.schema.json")?;
    write_schema::<HttpApiBody>(&output, "v3-http-api.schema.json")?;
    Ok(())
}

fn write_schema<T: JsonSchema>(
    directory: &std::path::Path,
    filename: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    write_root_schema(directory, filename, schema_for!(T))
}

fn write_root_schema(
    directory: &std::path::Path,
    filename: &str,
    schema: Schema,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut schema = serde_json::to_value(schema)?;
    if let Some(object) = schema.as_object_mut() {
        object.insert(
            "$id".to_owned(),
            serde_json::Value::String(format!("https://stoa.invalid/schema/{filename}")),
        );
        object.insert(
            "$schema".to_owned(),
            serde_json::Value::String("https://json-schema.org/draft/2020-12/schema".to_owned()),
        );
    }
    let bytes = serde_json::to_vec_pretty(&StableJson(schema))?;
    fs::write(directory.join(filename), [bytes, b"\n".to_vec()].concat())?;
    Ok(())
}

struct StableJson(serde_json::Value);

impl Serialize for StableJson {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        self.0.serialize(serializer)
    }
}
