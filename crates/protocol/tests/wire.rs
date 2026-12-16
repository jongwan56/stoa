//! Golden JSON for every control message variant: `DaemonMessage` and `DaemonServerMessage` on
//! `/ws/daemon/{daemonId}`, `ClientMessage` and `ServerMessage` on `/ws/client`, and for the HTTP
//! bodies this crate defines. Each sample must encode to its JSON in `tests/wire/` and that JSON
//! must decode back to the sample, so an edit that changes what goes over the wire fails here.
//!
//! After an intended wire change, regenerate the files with
//! `STOA_UPDATE_WIRE_FIXTURES=1 cargo test -p stoa-protocol --test wire` and check the diff
//! against every peer that still runs the previous shape.
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    fmt::Debug,
    path::PathBuf,
};

use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use stoa_domain::{
    ClientId, DaemonId, GlobalSequence, LayoutNode, MutationId, Name, Pane, PaneContent, PaneId,
    Revision, SplitAxis, Tab, TabId, Workspace, WorkspaceId,
};
use stoa_protocol::{
    AccessDevice, AccessDeviceKind, AccessDeviceList, AccessDeviceUpdate, AccessInvite,
    AccessInviteKind, AccessInviteRequest, AccessRedeemRequest, AccessRedeemResult,
    AgentBackgroundTask, AgentDirectRoute, AgentNotificationMode, AgentPaneHostUpdate,
    AgentPaneNotificationsUpdate, AgentPaneStatus, AgentSearchPane, AgentSearchRequest,
    AgentSearchResult, AgentSearchSession, AgentText, AgentTurnState, AggregateChange,
    AggregateRef, AggregateRevision, AggregateValue, AuthStatus, BuildVersion, ByteRange,
    ChangeBatch, ClientInstallationReceipt, ClientInstallationRequest, ClientInstallationStatus,
    ClientMessage, ClosedItemExcerpts, ClosedItemKind, ClosedItemSearchRequest,
    ClosedItemSearchResult, ClosedItemSummary, ClosedPaneKind, ClosedPaneSummary,
    ClosedPartSummary, ConversationAction, ConversationAgent, ConversationEntry, ConversationEvent,
    ConversationRequest, ConversationRole, ConversationView, DaemonActivity,
    DaemonAgentPaneCreateRequest, DaemonAgentPaneCreateResponse, DaemonAgentSessionBindRequest,
    DaemonConnectionStatus, DaemonHostKind, DaemonHostUpdate, DaemonHostVersion, DaemonHostWait,
    DaemonHostWaitReason, DaemonMaintenance, DaemonMaintenanceAction, DaemonMaintenanceRequest,
    DaemonMaintenanceState, DaemonMessage, DaemonProjection, DaemonServerMessage,
    DaemonSubagentProjectionCreateRequest, DaemonSubagentProjectionCreateResponse,
    DaemonUpdateState, DaemonVersion, ErrorResponse, GeneratedIdentity, GitNetworkAction,
    GitPaneCreateRequest, GitQuery, GitQueryRequest, GitRevision, HostAgent, HostAgentInventory,
    HostAgentsAction, HostAgentsRequest, HostInvalidJobFile, HostJobDetail, HostJobGateConfig,
    HostJobGateState, HostJobRun, HostJobSummary, HostJobsAction, HostJobsRequest,
    HostJobsResponse, HostJobsSummary, HostPreviewOpenRequest, HostPreviewSession, HostTitles,
    IdentityRename, IdentityRenameReceipt, IdentityView, InstallSessionCreated,
    InstallSessionPollRequest, InstallSessionPollResponse, InstallSessionRequest,
    InstallSessionSummary, MetadataResult, MetadataWork, MutationReceipt, PROTOCOL_MAJOR,
    ReleaseVersion, RevisionConflict, ServerMessage, TerminalCommand, TerminalDirectory,
    TerminalLoopbackRoute, TerminalRouteDescriptor, TerminalRouteRequest, VersionRange, Versions,
    WorkspaceIndex,
};
use uuid::Uuid;

const UPDATE: &str = "STOA_UPDATE_WIRE_FIXTURES";

#[test]
fn daemon_messages_keep_their_wire_shape() {
    check("daemon-message.json", daemon_messages());
}

#[test]
fn daemon_server_messages_keep_their_wire_shape() {
    check("daemon-server-message.json", daemon_server_messages());
}

#[test]
fn client_messages_keep_their_wire_shape() {
    check("client-message.json", client_messages());
}

#[test]
fn server_messages_keep_their_wire_shape() {
    check("server-message.json", server_messages());
}

/// HTTP request and response bodies the protocol crate defines, for Web and Daemon routes alike.
#[test]
fn http_bodies_keep_their_wire_shape() {
    let mut golden = Golden::open("http.json");
    golden.pin(
        "agentDirectRoute",
        &AgentDirectRoute {
            daemon_id: daemon(1),
            port: 57_325,
            ticket: "agent-ticket".into(),
            expires_at: 1_793_000_090,
        },
    );
    golden.pin(
        "agentPaneNotificationsUpdate",
        &AgentPaneNotificationsUpdate {
            notifications: AgentNotificationMode::Questions,
        },
    );

    golden.pin(
        "authStatus",
        &AuthStatus {
            authenticated: false,
            device: None,
        },
    );
    golden.pin(
        "authStatus/devices",
        &AuthStatus {
            authenticated: true,
            device: Some(AccessDevice {
                encryption_key: None,
                id: id(3),
                name: "Pixel".into(),
                kind: AccessDeviceKind::Device,
                created_at: "2026-11-08T14:00:00.000Z".into(),
                last_active_at: "2026-11-08T14:30:00.000Z".into(),
                current: true,
                own: true,
                notify_all: true,
                person_name: Some("지훈".into()),
                agent_notification_default: None,
            }),
        },
    );
    golden.pin(
        "accessInviteRequest",
        &AccessInviteRequest {
            intent_id: Some(id(15)),
            issue_token: Some("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA".into()),
            verifier: "RHyk1W8AD7di94tSG89wiR-kYVRqaGUlideLfJnBHRw".into(),
            ring_host_ids: None,
            ring: None,
            kind: AccessInviteKind::Daemon,
            daemon_id: Some(daemon(1)),
        },
    );
    golden.pin(
        "accessInviteRequest/device",
        &AccessInviteRequest {
            intent_id: None,
            issue_token: None,
            verifier: "RHyk1W8AD7di94tSG89wiR-kYVRqaGUlideLfJnBHRw".into(),
            ring_host_ids: Some(vec![]),
            ring: Some("LExPTVzwZL9v34s6WW6tPoPfKe3lV2qgnGmGOmKozghCHVg2dSQ".into()),
            kind: AccessInviteKind::Device,
            daemon_id: None,
        },
    );
    golden.pin(
        "accessInvite",
        &AccessInvite {
            invite_id: id(15),
            code: "ABCDE-FGHJK".into(),
            url: "https://stoa.example.com/pair/ABCDE-FGHJK".into(),
            expires_at: "2026-11-08T15:00:00.000Z".into(),
        },
    );
    golden.pin(
        "accessRedeemRequest",
        &AccessRedeemRequest {
            intent_id: Some("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA".into()),
            redeem_proof: Some("A-qqAQ0Rp9NNLlVbxr2LNtHqrSWLBFFQPfWeA_2OxMU".into()),
            encryption_key: Some("MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEOtOGGpViE5JRa7WT7wVYPtLlhm9ctiYKMBcjf9ibkK_Qlhx-NwdaZ5GjnGH1YpWwK20mVnthXmCqQe4cjoM4jQ".into()),
            code: "ABCDE-FGHJK".into(),
            device_name: "Pixel".into(),
            remember: true,
            person_name: Some("지훈".into()),
        },
    );
    golden.pin(
        "accessRedeemResult",
        &AccessRedeemResult {
            pairing: None,
            ring: None,
            device_id: id(3),
            daemon_ids: vec![daemon(1)],
            joined: true,
            person_name: Some("지훈".into()),
        },
    );
    golden.pin(
        "accessDeviceList",
        &AccessDeviceList {
            devices: vec![AccessDevice {
                encryption_key: None,
                id: id(3),
                name: "Pixel".into(),
                kind: AccessDeviceKind::Temporary,
                created_at: "2026-11-08T14:00:00.000Z".into(),
                last_active_at: "2026-11-08T14:30:00.000Z".into(),
                current: true,
                own: true,
                notify_all: false,
                person_name: None,
                agent_notification_default: None,
            }],
        },
    );
    golden.pin(
        "accessDeviceUpdate",
        &AccessDeviceUpdate {
            name: Some("Work phone".into()),
            notify_all: Some(true),
            person_name: Some("지훈".into()),
            agent_notification_default: None,
        },
    );
    golden.pin(
        "daemonAgentPaneCreateRequest",
        &DaemonAgentPaneCreateRequest {
            operation_id: id(1),
            source_pane_id: pane(1),
            provider: "codex".into(),
            provider_session_id: "thread".into(),
        },
    );
    golden.pin(
        "daemonAgentPaneCreateResponse",
        &DaemonAgentPaneCreateResponse {
            daemon_id: daemon(1),
            pane_id: pane(1),
        },
    );
    golden.pin(
        "daemonAgentSessionBindRequest",
        &DaemonAgentSessionBindRequest {
            provider: "claude".into(),
            provider_session_id: "session".into(),
        },
    );
    golden.pin(
        "daemonSubagentProjectionCreateRequest",
        &DaemonSubagentProjectionCreateRequest {
            operation_id: id(2),
            parent_pane_id: pane(1),
            pane_id: pane(2),
            provider: "codex".into(),
            provider_subagent_id: "child".into(),
        },
    );
    golden.pin(
        "daemonSubagentProjectionCreateResponse",
        &DaemonSubagentProjectionCreateResponse { pane_id: pane(2) },
    );
    golden.pin(
        "errorResponse",
        &ErrorResponse {
            code: "conflict".into(),
            message: "Host 연결이 끊어졌습니다.".into(),
        },
    );
    golden.pin(
        "gitPaneCreateRequest",
        &GitPaneCreateRequest {
            operation_id: id(3),
            source_pane_id: pane(1),
            path: "/work".into(),
        },
    );
    golden.pin(
        "hostPreviewOpenRequest",
        &HostPreviewOpenRequest {
            embedded: false,
            native_pane: false,
            url: "http://localhost:5173/app".into(),
        },
    );
    golden.pin(
        "previewAddress",
        &stoa_protocol::PreviewAddress {
            supported: true,
            address: Some("http://localhost:5173/dashboard".into()),
        },
    );
    golden.pin(
        "savePreviewAddress",
        &stoa_protocol::SavePreviewAddress {
            address: "http://localhost:5173/dashboard".into(),
        },
    );
    golden.pin(
        "hostPreviewSession",
        &HostPreviewSession {
            id: id(6),
            url: "https://b-00000000000070008000000000000006.preview.example.com/_stoa/open#grant"
                .into(),
            origin: "https://b-00000000000070008000000000000006.preview.example.com".into(),
            address: "http://localhost:5173/app".into(),
        },
    );
    golden.pin("hostAgentInventory", &host_agent_inventory());
    // What a Host's sealed `runtime.terminalCommands` and `runtime.terminalDirectories` carry.
    golden.pin(
        "terminalCommands",
        &vec![TerminalCommand {
            pane_id: pane(1),
            command: "htop".into(),
        }],
    );
    golden.pin(
        "terminalDirectories",
        &vec![TerminalDirectory {
            pane_id: pane(1),
            directory: "~".into(),
        }],
    );
    golden.pin(
        "conversationEvent",
        &ConversationEvent::Running { running: true },
    );
    // A Host sentence travels with its key and slot values, which each device renders in its
    // own language.
    golden.pin(
        "conversationActivity",
        &ConversationEvent::Entry {
            entry: ConversationEntry {
                id: id(7),
                role: ConversationRole::Activity,
                text: "Stopped ‘araso’".into(),
                text_text: Some(AgentText {
                    kind: "daemonAgents.assistant.activity.stopped".into(),
                    params: BTreeMap::from([("title".into(), "araso".into())]),
                }),
                at_ms: 1,
                pane_id: Some(pane(1)),
                spoken: false,
            },
            agent: None,
        },
    );
    golden.pin(
        "conversationError",
        &ConversationEvent::Error {
            message: "Didn't get an answer.".into(),
            message_text: Some(AgentText {
                kind: "daemonAgents.assistant.noAnswer".into(),
                params: BTreeMap::new(),
            }),
        },
    );
    golden.pin(
        "identityRename",
        &IdentityRename {
            id: id(4),
            title: Some(
                "e1.1.identity.manualTitle.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
                    .to_owned()
                    .try_into()
                    .unwrap(),
            ),
            expected_revision: 3,
        },
    );
    golden.pin(
        "identityRename/clear",
        &IdentityRename {
            id: id(4),
            title: None,
            expected_revision: 4,
        },
    );
    golden.pin("identityView", &identity_view());
    golden.pin("identityRenameReceipt", &IdentityRenameReceipt { ok: true });
    golden.pin(
        "closedItemSummary",
        &ClosedItemSummary {
            daemon_id: daemon(1),
            id: "closed-1".into(),
            kind: ClosedItemKind::Tab,
            name: "Main".into(),
            workspace_name: "Stoa".into(),
            host_name: Some("Studio".into()),
            tab_name: None,
            tab_count: 1,
            pane_count: 2,
            pane: None,
            description: Some("배포 전 점검".into()),
            parts: vec![ClosedPartSummary {
                name: "Terminal".into(),
                description: None,
            }],
            paths: vec!["/repo".into()],
            closed_at: "2026-10-27T09:00:00.000Z".into(),
        },
    );
    golden.pin(
        "closedItemSummary/unassigned",
        &ClosedItemSummary {
            daemon_id: daemon(1),
            id: "closed-2".into(),
            kind: ClosedItemKind::Workspace,
            name: "Stoa".into(),
            workspace_name: "Stoa".into(),
            host_name: None,
            tab_name: None,
            tab_count: 0,
            pane_count: 0,
            pane: None,
            description: None,
            parts: Vec::new(),
            paths: Vec::new(),
            closed_at: "2026-10-27T09:00:00.000Z".into(),
        },
    );
    golden.pin(
        "closedItemSummary/pane",
        &ClosedItemSummary {
            daemon_id: daemon(1),
            id: "closed-3".into(),
            kind: ClosedItemKind::Pane,
            name: "Terminal".into(),
            workspace_name: "Stoa".into(),
            host_name: Some("Studio".into()),
            tab_name: Some("Main".into()),
            tab_count: 1,
            pane_count: 1,
            pane: Some(ClosedPaneSummary {
                kind: ClosedPaneKind::Agent,
                provider: Some("claude".into()),
            }),
            description: None,
            parts: Vec::new(),
            paths: Vec::new(),
            closed_at: "2026-10-27T09:00:00.000Z".into(),
        },
    );
    golden.pin(
        "clientInstallationRequest",
        &ClientInstallationRequest {
            installation_id: id(10),
            platform: "android".into(),
            shell_version: "0.2.14".into(),
            push_provider: "fcm".into(),
            token: "t".repeat(32),
        },
    );
    for (name, status) in [
        (
            "clientInstallationReceipt",
            ClientInstallationStatus::Registered,
        ),
        (
            "clientInstallationReceipt/revoked",
            ClientInstallationStatus::Revoked,
        ),
    ] {
        golden.pin(
            name,
            &ClientInstallationReceipt {
                installation_id: id(10),
                status,
            },
        );
    }
    golden.pin(
        "agentSearchRequest",
        &AgentSearchRequest {
            query: "ingress 전환".into(),
        },
    );
    golden.pin("agentSearchResult", &agent_search_result());
    // A Daemon that keeps no sessions sends the Panes alone.
    golden.pin(
        "agentSearchResult/panesOnly",
        &AgentSearchResult {
            sessions: Vec::new(),
            ..agent_search_result()
        },
    );
    golden.pin(
        "closedItemSearchRequest",
        &ClosedItemSearchRequest {
            daemon_ids: vec![daemon(1)],
            query: "게임 컨트롤러".into(),
        },
    );
    golden.pin(
        "closedItemSearchResult",
        &ClosedItemSearchResult {
            items: vec![ClosedItemExcerpts {
                id: "closed-1".into(),
                excerpts: vec!["무선 게임 컨트롤러를 추천해줘".into()],
            }],
        },
    );
    golden.pin(
        "hostAgentsRequest",
        &HostAgentsRequest {
            action: HostAgentsAction::SetEnabled {
                id: "codex".into(),
                enabled: false,
            },
        },
    );
    golden.pin(
        "hostJobsRequest/list",
        &HostJobsRequest {
            action: HostJobsAction::List,
        },
    );
    golden.pin(
        "hostJobsRequest/setEnabled",
        &HostJobsRequest {
            action: HostJobsAction::SetEnabled {
                job_id: id(60),
                enabled: false,
            },
        },
    );
    golden.pin(
        "hostJobsRequest/delete",
        &HostJobsRequest {
            action: HostJobsAction::Delete { job_id: id(60) },
        },
    );
    golden.pin("hostJobsResponse/list", &host_jobs_list_response());
    golden.pin("hostJobsResponse/show", &host_jobs_show_response());
    golden.pin(
        "hostJobsResponse/delete",
        &HostJobsResponse::Delete { job_id: id(60) },
    );
    golden.pin(
        "daemonMaintenanceRequest",
        &DaemonMaintenanceRequest {
            action: DaemonMaintenanceAction::RestartDaemon,
        },
    );
    let maintenance: DaemonMaintenance = DaemonMaintenance {
        operation_id: id(12),
        action: DaemonMaintenanceAction::Upgrade,
        state: DaemonMaintenanceState::Running,
        phase: "building".into(),
        detail: Some(
            "e1.1.maintenance.detail.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
                .to_owned()
                .try_into()
                .unwrap(),
        ),
        summary: "서명된 릴리스를 확인하고 설치를 준비하고 있습니다.".into(),
        error_code: None,
        target_version: Some("0.2.130".into()),
        started_at: 1_793_000_000,
        updated_at: 1_793_000_060,
    };
    golden.pin("daemonMaintenance", &maintenance);
    golden.pin(
        "versions",
        &Versions::<stoa_protocol::Sealed> {
            server: BuildVersion {
                version: "0.2.333".into(),
                commit: Some("78b7ef7".into()),
                fingerprint: None,
            },
            web: Some(BuildVersion {
                version: "0.2.333".into(),
                commit: None,
                fingerprint: Some("5f2b1c9e0a4d7e3186c2f0b9a1d4e7f3".into()),
            }),
            latest_daemon: Some(ReleaseVersion {
                version: Some("0.2.130".into()),
                checked_at: 1_793_000_000,
            }),
            latest_android: None,
            daemons: HashMap::from([(
                daemon(1),
                DaemonVersion {
                    version: Some("0.2.129".into()),
                    update: DaemonUpdateState::Available,
                    maintenance: Some(maintenance),
                    activity: DaemonActivity {
                        active_agents: 1,
                        terminals: 2,
                    },
                    hosts: vec![DaemonHostVersion {
                        kind: DaemonHostKind::Terminal,
                        version: None,
                        generation: Some(3),
                        target_generation: 3,
                        compatible_generation: None,
                        update: DaemonHostUpdate::Current,
                        waiting: None,
                    }],
                },
            )]),
        },
    );
    let updates = [
        DaemonUpdateState::Available,
        DaemonUpdateState::Current,
        DaemonUpdateState::Ahead,
        DaemonUpdateState::Unknown,
    ];
    for update in &updates {
        let value = serde_json::to_value(update).expect("the state encodes");
        golden.pin(
            &format!("daemonUpdateState/{}", value.as_str().expect("a string")),
            update,
        );
    }
    golden.pin(
        "versions/minimal",
        &Versions::<stoa_protocol::Sealed> {
            server: BuildVersion {
                version: "0.2.333".into(),
                commit: None,
                fingerprint: None,
            },
            web: None,
            latest_daemon: None,
            latest_android: Some(ReleaseVersion {
                version: Some("0.2.15".into()),
                checked_at: 1_793_000_000,
            }),
            daemons: HashMap::new(),
        },
    );
    golden.pin(
        "installSessionCreated",
        &InstallSessionCreated {
            session_id: id(5),
            polling_secret: "polling-secret".into(),
            user_code: "ABCD-EFGH".into(),
            verification_url: "https://stoa.example/install/ABCD-EFGH".into(),
            interval_seconds: 5,
            expires_at: "2026-10-27T09:10:00Z".into(),
        },
    );
    golden.pin(
        "installSessionPollRequest",
        &InstallSessionPollRequest {
            polling_secret: "polling-secret".into(),
        },
    );
    let polls = [
        (
            "installSessionPollResponse/approved",
            InstallSessionPollResponse::Approved {
                daemon_id: daemon(1),
                credential: "daemon-credential".into(),
                name: name("Studio"),
                pairing: None,
            },
        ),
        (
            "installSessionPollResponse/approvedFromLink",
            InstallSessionPollResponse::Approved {
                daemon_id: daemon(1),
                credential: "daemon-credential".into(),
                name: name("Studio"),
                pairing: Some(stoa_protocol::InstallPairing {
                    invite_id: id(8),
                    device_id: id(9),
                    device_name: "Chrome · macOS".into(),
                }),
            },
        ),
        (
            "installSessionPollResponse/denied",
            InstallSessionPollResponse::Denied,
        ),
        (
            "installSessionPollResponse/expired",
            InstallSessionPollResponse::Expired,
        ),
        (
            "installSessionPollResponse/pending",
            InstallSessionPollResponse::Pending,
        ),
    ];
    for (name, poll) in &polls {
        golden.pin(name, poll);
    }
    every_variant_sampled("http.json", "status", polls.iter().map(|(_, poll)| poll));
    golden.pin(
        "installSessionRequest",
        &InstallSessionRequest {
            hostname: None,
            platform: "macos".into(),
            architecture: "aarch64".into(),
            daemon_version: "0.2.129".into(),
            existing_daemon_id: Some(daemon(1)),
            setup_code: None,
            verifier: None,
        },
    );
    golden.pin(
        "installSessionRequest/new",
        &InstallSessionRequest {
            hostname: Some("team-mac".into()),
            platform: "macos".into(),
            architecture: "aarch64".into(),
            daemon_version: "0.2.160".into(),
            existing_daemon_id: None,
            setup_code: None,
            verifier: Some("Z3VhcmQtdGhlLWFwcHJvdmFsLWxpbmstc2VjcmV0cyE".into()),
        },
    );
    golden.pin(
        "installSessionRequest/firstHost",
        &InstallSessionRequest {
            hostname: Some("team-mac".into()),
            platform: "linux".into(),
            architecture: "x86_64".into(),
            daemon_version: "0.2.400".into(),
            existing_daemon_id: None,
            setup_code: Some("ABCD-EFGH-JKLM-NPQR".into()),
            verifier: None,
        },
    );
    golden.pin(
        "installSessionSummary",
        &InstallSessionSummary {
            user_code: "ABCD-EFGH".into(),
            hostname: "studio".into(),
            platform: "macos".into(),
            architecture: "aarch64".into(),
            daemon_version: "0.2.129".into(),
            expires_at: "2026-10-27T09:10:00Z".into(),
            existing_daemon_id: Some(daemon(1)),
        },
    );
    golden.pin(
        "installSessionSummary/new",
        &InstallSessionSummary {
            user_code: "JKLM-NPQR".into(),
            hostname: "team-mac".into(),
            platform: "macos".into(),
            architecture: "aarch64".into(),
            daemon_version: "0.2.330".into(),
            expires_at: "2026-10-27T09:10:00Z".into(),
            existing_daemon_id: None,
        },
    );
    golden.pin(
        "deviceMessageRequest/ring",
        &stoa_protocol::DeviceMessageRequest {
            id: id(10),
            to: id(9),
            kind: stoa_protocol::DeviceMessageKind::Ring,
            body: "c2FsdC1hbmQtc2VhbGVkLXJpbmc".into(),
            daemon_id: Some(daemon(1)),
        },
    );
    golden.pin(
        "deviceMessageList",
        &stoa_protocol::DeviceMessageList {
            messages: vec![stoa_protocol::DeviceMessage {
                id: id(11),
                from: id(9),
                kind: stoa_protocol::DeviceMessageKind::Link,
                body: "{\"link\":\"bGluaw\"}".into(),
                daemon_id: None,
            }],
        },
    );
    golden.pin(
        "accessInvitePreview",
        &stoa_protocol::AccessInvitePreview {
            kind: AccessInviteKind::Device,
            person_name: Some("Jamie".into()),
        },
    );
    golden.pin(
        "accessInvitePreviewRequest",
        &stoa_protocol::AccessInvitePreviewRequest {
            code: "ABCDE-FGHJK".into(),
            verifier: "dmVyaWZpZXItb2YtdGhlLWludml0YXRpb24tc2VjcmV0".into(),
        },
    );
    golden.pin(
        "installApprovalRequest",
        &stoa_protocol::InstallApprovalRequest {
            redeem_proof: "cHJvb2Ytb2YtdGhlLWFwcHJvdmFsLWxpbmstc2VjcmV0".into(),
            invite_id: id(8),
        },
    );
    golden.pin(
        "installApproval",
        &stoa_protocol::InstallApproval {
            pairing: Some(stoa_protocol::RedeemedPairing {
                invite_id: id(8),
                daemon_id: daemon(2),
            }),
        },
    );
    let workspace = Workspace {
        forked: false,
        id: WorkspaceId::from_uuid(id(6)),
        daemon_id: daemon(1),
        name: name("Stoa"),
        revision: Revision::default(),
        tab_ids: Vec::new(),
    };
    let work = MetadataWork {
        workspace,
        tabs: Vec::new(),
        identities: vec![identity_view()],
    };
    golden.pin("metadataWork", &work);
    golden.pin(
        "metadataResult",
        &MetadataResult {
            source: work,
            identities: vec![GeneratedIdentity {
                id: id(6),
                title: "Stoa".into(),
                description: "Wire cleanup".into(),
            }],
        },
    );
    let revisions = vec![AggregateRevision {
        aggregate: AggregateRef::Tab {
            id: TabId::from_uuid(id(7)),
        },
        revision: revision(8),
    }];
    let receipts = [
        (
            "mutationReceipt/applied",
            MutationReceipt::Applied {
                sequence: sequence(42),
                revisions: revisions.clone(),
            },
        ),
        (
            "mutationReceipt/conflict",
            MutationReceipt::Conflict {
                conflicts: vec![RevisionConflict {
                    aggregate: AggregateRef::WorkspaceIndex,
                    expected: revision(3),
                    actual: revision(4),
                }],
            },
        ),
        (
            "mutationReceipt/duplicate",
            MutationReceipt::Duplicate {
                sequence: sequence(42),
                revisions,
            },
        ),
        (
            "mutationReceipt/rejected",
            MutationReceipt::Rejected {
                code: "invalid_request".into(),
                message: "unknown Pane".into(),
            },
        ),
    ];
    for (name, receipt) in &receipts {
        golden.pin(name, receipt);
    }
    every_variant_sampled(
        "http.json",
        "status",
        receipts.iter().map(|(_, receipt)| receipt),
    );
    golden.pin(
        "terminalRouteDescriptor",
        &TerminalRouteDescriptor {
            loopback: Some(TerminalLoopbackRoute {
                url: "ws://127.0.0.1:57324/terminal".into(),
                ticket: "terminal-ticket".into(),
                expires_at: 1_793_000_030,
            }),
        },
    );
    golden.pin(
        "terminalRouteDescriptor/relayOnly",
        &TerminalRouteDescriptor { loopback: None },
    );
    golden.pin(
        "terminalRouteRequest",
        &TerminalRouteRequest {
            attachment_id: id(9),
        },
    );
    golden.pin(
        "fileDownloadHeader/preview",
        &stoa_protocol::FileDownloadHeader::ReadySealed {
            size: 125,
            start: 0,
            end: 124,
            partial: false,
        },
    );
    golden.finish();
}

/// Values a newer peer may send decode as unknown, and optional placement fields round-trip.
#[test]
fn newer_values_and_optional_placements_decode() {
    let newer_host: DaemonHostVersion =
        decode(json!({"kind": "browser", "targetGeneration": 1, "update": "staged"}));
    assert_eq!(
        (newer_host.kind, newer_host.update),
        (DaemonHostKind::Other, DaemonHostUpdate::Unknown)
    );
    let new_workspace: stoa_protocol::DaemonAgentPanePlacement =
        decode(json!({"type": "newWorkspace"}));
    assert_eq!(
        new_workspace,
        stoa_protocol::DaemonAgentPanePlacement::NewWorkspace { name: None }
    );
    assert_eq!(
        serde_json::to_value(&new_workspace).unwrap(),
        json!({"type": "newWorkspace"})
    );
    let named_workspace = stoa_protocol::DaemonAgentPanePlacement::NewWorkspace {
        name: Some(name("Jobs")),
    };
    let named_json = serde_json::to_value(&named_workspace).unwrap();
    assert_eq!(named_json, json!({"type": "newWorkspace", "name": "Jobs"}));
    assert_eq!(
        decode::<stoa_protocol::DaemonAgentPanePlacement>(named_json),
        named_workspace
    );
}

/// What a device seals for the Host requests that carry a protocol query or action. The Daemon
/// reads them with the request kind as `type`.
#[test]
fn sealed_host_request_bodies_keep_their_wire_shape() {
    let mut golden = Golden::open("sealed-host-request.json");
    for (name, query) in [
        ("gitQueryRequest/changes", GitQuery::Changes),
        (
            "gitQuery/commit",
            GitQuery::Commit {
                oid: "a1b2c3d".into(),
            },
        ),
        (
            "gitQuery/fileDiff",
            GitQuery::FileDiff {
                revision: GitRevision::Commit {
                    oid: "a1b2c3d".into(),
                },
                path: "README.md".into(),
            },
        ),
        (
            "gitQuery/files/staged",
            GitQuery::Files {
                revision: GitRevision::Staged,
            },
        ),
        (
            "gitQuery/files/unstaged",
            GitQuery::Files {
                revision: GitRevision::Unstaged,
            },
        ),
        ("gitQueryRequest/history", GitQuery::History { limit: 50 }),
        (
            "gitQuery/network/fetch",
            git_network(GitNetworkAction::Fetch),
        ),
        (
            "gitQueryRequest/network/pull",
            git_network(GitNetworkAction::Pull),
        ),
        (
            "gitQueryRequest/network/push",
            git_network(GitNetworkAction::Push),
        ),
        (
            "gitQueryRequest/workbench",
            GitQuery::Workbench { limit: 100 },
        ),
    ] {
        golden.pin(
            name,
            &GitQueryRequest {
                pane_id: pane(1),
                path: "/work".into(),
                query,
            },
        );
    }
    for (name, request) in [
        (
            "hostAgentsRequest/addCustom",
            HostAgentsRequest {
                action: HostAgentsAction::AddCustom {
                    label: "Gemini".into(),
                    command: vec!["gemini".into(), "--acp".into()],
                },
            },
        ),
        (
            "hostAgentsRequest/refresh",
            HostAgentsRequest {
                action: HostAgentsAction::Refresh,
            },
        ),
        (
            "hostAgentsRequest/remove",
            HostAgentsRequest {
                action: HostAgentsAction::Remove {
                    id: "acp-gemini".into(),
                },
            },
        ),
        (
            "hostAgentsRequest/setEnabled",
            HostAgentsRequest {
                action: HostAgentsAction::SetEnabled {
                    id: "codex".into(),
                    enabled: false,
                },
            },
        ),
        (
            "hostAgentsRequest/setTitles",
            HostAgentsRequest {
                action: HostAgentsAction::SetTitles {
                    titles: host_titles(),
                },
            },
        ),
    ] {
        golden.pin(name, &request);
    }
    for (name, request) in [
        (
            "conversationRequest/read",
            ConversationRequest {
                action: ConversationAction::Read,
            },
        ),
        (
            "conversationRequest/send",
            ConversationRequest {
                action: ConversationAction::Send {
                    text: "지금 뭐 돌고 있어?".into(),
                    view: Some(conversation_view()),
                    agent: Some(conversation_agent()),
                },
            },
        ),
        (
            "conversationRequest/stop",
            ConversationRequest {
                action: ConversationAction::Stop,
            },
        ),
        (
            "conversationRequest/clear",
            ConversationRequest {
                action: ConversationAction::Clear,
            },
        ),
        (
            "conversationRequest/history",
            ConversationRequest {
                action: ConversationAction::History,
            },
        ),
        (
            "conversationRequest/open",
            ConversationRequest {
                action: ConversationAction::Open {
                    conversation_id: id(87),
                },
            },
        ),
        (
            "conversationRequest/voiceStart",
            ConversationRequest {
                action: ConversationAction::VoiceStart {
                    session_id: id(79),
                    sdp: "v=0\r\n".into(),
                    view: None,
                    agent: None,
                },
            },
        ),
        (
            "conversationRequest/view",
            ConversationRequest {
                action: ConversationAction::View {
                    session_id: id(79),
                    view: conversation_view(),
                },
            },
        ),
        (
            "conversationRequest/voiceStop",
            ConversationRequest {
                action: ConversationAction::VoiceStop { session_id: id(79) },
            },
        ),
        (
            "conversationRequest/agents",
            ConversationRequest {
                action: ConversationAction::Agents,
            },
        ),
    ] {
        golden.pin(name, &request);
    }
    for (name, request) in [
        (
            "hostJobsRequest/list",
            HostJobsRequest {
                action: HostJobsAction::List,
            },
        ),
        (
            "hostJobsRequest/show",
            HostJobsRequest {
                action: HostJobsAction::Show { job_id: id(60) },
            },
        ),
        (
            "hostJobsRequest/setEnabled",
            HostJobsRequest {
                action: HostJobsAction::SetEnabled {
                    job_id: id(60),
                    enabled: true,
                },
            },
        ),
        (
            "hostJobsRequest/run",
            HostJobsRequest {
                action: HostJobsAction::Run {
                    job_id: id(60),
                    skip_gate: false,
                },
            },
        ),
        (
            "hostJobsRequest/delete",
            HostJobsRequest {
                action: HostJobsAction::Delete { job_id: id(60) },
            },
        ),
    ] {
        golden.pin(name, &request);
    }
    golden.finish();
}

fn daemon_messages() -> Vec<(&'static str, DaemonMessage)> {
    let sample = |purpose| {
        format!("e1.1.{purpose}.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
            .try_into()
            .unwrap()
    };
    vec![
        (
            "sealedRuntime",
            DaemonMessage::SealedRuntime {
                sealed: sample("runtime.hostAgents"),
                device_id: None,
                bundle_id: None,
            },
        ),
        (
            "sealedHostRpcResult",
            DaemonMessage::SealedHostRpcResult(stoa_protocol::HostRpcResult {
                request_id: id(26),
                sealed: sample("rpc.hostAgents.result"),
            }),
        ),
        ("keysMissing", DaemonMessage::KeysMissing),
        (
            "shareKeyEndedAck",
            DaemonMessage::ShareKeyEndedAck {
                key_share_id: id(8),
            },
        ),
        (
            "hostDeliveryHandled",
            DaemonMessage::HostDeliveryHandled { delivery_id: id(6) },
        ),
        (
            "pairAccept",
            DaemonMessage::PairAccept(stoa_protocol::PairAccept {
                invite_id: id(7),
                device_id: id(3),
                removal_revision: 9_007_199_254_740_993,
                nonce_h: "host-nonce".into(),
                identity_key: "host-public-key".into(),
                generations: Vec::new(),
                mac_h: "host-mac".into(),
            }),
        ),
        (
            "pairRejected",
            DaemonMessage::PairRejected {
                invite_id: id(7),
                device_id: id(3),
            },
        ),
        (
            "agentRouteAuthorized",
            DaemonMessage::AgentRouteAuthorized {
                request_id: id(1),
                accepted: true,
            },
        ),
        (
            "heartbeat",
            DaemonMessage::Heartbeat {
                sent_at: "2026-10-27T09:00:00Z".into(),
            },
        ),
        (
            "hello",
            DaemonMessage::Hello {
                daemon_id: daemon(1),
                versions: VersionRange::default(),
                capabilities: vec![
                    "terminalLoopback:57324".into(),
                    "agentLoopbackV1:57325".into(),
                ],
                platform: "macos".into(),
                version: "0.2.129".into(),
                hosts: vec![
                    DaemonHostVersion {
                        kind: DaemonHostKind::Agent,
                        version: Some("0.2.129".into()),
                        generation: Some(7),
                        target_generation: 8,
                        compatible_generation: None,
                        update: DaemonHostUpdate::Automatic,
                        waiting: Some(DaemonHostWait {
                            reason: DaemonHostWaitReason::Turn,
                            pane_id: Some(pane(1)),
                            pane_count: None,
                            since: 1_793_000_000,
                        }),
                    },
                    DaemonHostVersion {
                        kind: DaemonHostKind::Terminal,
                        version: None,
                        generation: None,
                        target_generation: 6,
                        compatible_generation: None,
                        update: DaemonHostUpdate::Unknown,
                        waiting: None,
                    },
                ],
            },
        ),
        (
            "hostJobsSummary",
            DaemonMessage::HostJobsSummary {
                summary: host_jobs_summary(),
            },
        ),
        (
            "preview_state_cookies",
            DaemonMessage::PreviewStateResult {
                request_id: id(60),
                response: Some(stoa_protocol::PreviewStateResponse::Cookies {
                    cookies: vec![stoa_protocol::PreviewCookie {
                        port: 5173,
                        name: "sample-session".into(),
                        value: "fixture".into(),
                        path: "/".into(),
                        secure: true,
                        same_site: stoa_protocol::PreviewSameSite::Lax,
                        expires_at: 1_800_000_000,
                    }],
                }),
            },
        ),
        (
            "conversationPaneRequest",
            DaemonMessage::ConversationPaneRequest {
                bundle_id: id(72),
                pane_id: pane(7),
            },
        ),
        (
            "maintenanceProgress",
            DaemonMessage::MaintenanceProgress {
                operation_id: id(12),
                report_id: Some(id(29)),
                action: DaemonMaintenanceAction::Upgrade,
                state: DaemonMaintenanceState::Running,
                phase: stoa_protocol::MaintenancePhase::Building,
                error_code: None,
                sealed_detail: Some(sample("maintenance.detail")),
            },
        ),
        (
            "maintenanceProgress/finished",
            DaemonMessage::MaintenanceProgress {
                operation_id: id(13),
                report_id: Some(id(29)),
                action: DaemonMaintenanceAction::RestartAllHosts,
                state: DaemonMaintenanceState::Succeeded,
                phase: stoa_protocol::MaintenancePhase::Complete,
                error_code: None,
                sealed_detail: None,
            },
        ),
        (
            "maintenanceProgress/failed",
            DaemonMessage::MaintenanceProgress {
                operation_id: id(14),
                report_id: Some(id(29)),
                action: DaemonMaintenanceAction::RestartDaemon,
                state: DaemonMaintenanceState::Failed,
                phase: stoa_protocol::MaintenancePhase::Failed,
                error_code: Some(stoa_protocol::MaintenanceErrorCode::MaintenanceFailed),
                sealed_detail: Some(sample("maintenance.detail")),
            },
        ),
        (
            "forceMoveAgentPaneResult",
            DaemonMessage::ForceMoveAgentPaneResult {
                request_id: id(15),
                ok: true,
                failure: None,
            },
        ),
        (
            "forceMoveAgentPaneResult/error",
            DaemonMessage::ForceMoveAgentPaneResult {
                request_id: id(16),
                ok: false,
                failure: Some(stoa_protocol::HostControlFailure {
                    code: stoa_protocol::HostControlErrorCode::ForceMoveFailed,
                    detail: Some(sample("rpc.error")),
                }),
            },
        ),
        (
            "jobHookResult",
            DaemonMessage::JobHookResult {
                request_id: id(17),
                status: 202,
                body: json!({"accepted": true, "runId": "run-1"}),
            },
        ),
        ("powerState", DaemonMessage::PowerState { sleeping: true }),
        (
            "hostVersions",
            DaemonMessage::HostVersions {
                hosts: vec![DaemonHostVersion {
                    kind: DaemonHostKind::Agent,
                    version: Some("0.2.136".into()),
                    generation: Some(15),
                    target_generation: 16,
                    compatible_generation: None,
                    update: DaemonHostUpdate::Automatic,
                    waiting: Some(DaemonHostWait {
                        reason: DaemonHostWaitReason::OpenPanes,
                        pane_id: None,
                        pane_count: Some(3),
                        since: 1_793_000_100,
                    }),
                }],
            },
        ),
        (
            "ready",
            DaemonMessage::Ready {
                protocol_major: PROTOCOL_MAJOR,
                recovery_pending: 2,
            },
        ),
        (
            "terminalError",
            DaemonMessage::TerminalError {
                request_id: Some(id(18)),
                pane_id: pane(1),
                code: stoa_protocol::TerminalControlError::PtySpawnFailed,
                detail: None,
            },
        ),
        (
            "terminalError/unrequested",
            DaemonMessage::TerminalError {
                request_id: None,
                pane_id: pane(1),
                code: stoa_protocol::TerminalControlError::PtyCloseFailed,
                detail: None,
            },
        ),
        (
            "terminalReady",
            DaemonMessage::TerminalReady {
                request_id: id(20),
                pane_id: pane(1),
                generation_id: id(21),
            },
        ),
    ]
}

fn daemon_server_messages() -> Vec<(&'static str, DaemonServerMessage)> {
    let sample = |purpose| {
        format!("e1.1.{purpose}.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
            .try_into()
            .unwrap()
    };
    vec![
        ("sealedHostRpc", DaemonServerMessage::SealedHostRpc {
            request: stoa_protocol::HostRpcRequest {
                request_id: id(26), kind: stoa_protocol::HostRpcKind::PreviewAddress,
                pane_id: Some(pane(2)), sealed: sample("rpc.previewAddress"),
            },
            bundle_id: id(4), device_id: id(3),
            preview: Some(stoa_protocol::PreviewAddressPolicy {
                files: false, gateway_host: Some("preview.example.com".into()),
            }),
            language: "ko".into(),
        }),
        ("keyRecipients", DaemonServerMessage::KeyRecipients(stoa_protocol::KeyRecipients {
            devices: vec![stoa_protocol::KeyRecipient {
                device_id: id(3), encryption_key: Some("device-public-key".into()),
            }],
            removal_revision: 0, removals: Vec::new(),
        })),
        ("pairHello", DaemonServerMessage::PairHello(stoa_protocol::PendingPairHello {
                    removal_revision: 0,
            expires_at: 1_800_000_000,
            hello: stoa_protocol::PairHello {
            invite_id: id(7), device_id: id(3), encryption_key: "device-public-key".into(),
            nonce_d: "device-nonce".into(), mac_d: "device-mac".into(),
            },
        })),
        ("maintenanceProgressReceived", DaemonServerMessage::MaintenanceProgressReceived { report_id: id(29) }),
        ("startKeyReset", DaemonServerMessage::StartKeyReset),
        ("keyResetCompleted", DaemonServerMessage::KeyResetCompleted { reset_id: id(8) }),
        ("shareKeyEnded", DaemonServerMessage::ShareKeyEnded { key_share_id: id(8) }),
        ("terminalAttachmentEnded", DaemonServerMessage::TerminalAttachmentEnded {
            pane_id: pane(3), attachment_id: id(4), client_salt: [0; 16],
        }),
        ("hostDelivery", DaemonServerMessage::HostDelivery(stoa_protocol::HostDelivery {
            id: id(6), bundle_id: id(4), device_id: id(3), removal_revision: 9_007_199_254_740_993,
            sealed: "e1.1.rpc.inviteKey.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA".to_owned().try_into().unwrap(),
        })),

        (
            "authorizeAgentRoute",
            DaemonServerMessage::AuthorizeAgentRoute {
                request_id: id(1),
                ticket_hash: "agent-ticket-hash".into(),
                expires_at: 1_793_000_090,
                origin: "https://stoa.example".into(),
            },
        ),
        (
            "authorizeTerminalRoute",
            DaemonServerMessage::AuthorizeTerminalRoute {
                ticket_hash: "terminal-ticket-hash".into(),
                pane_id: pane(1),
                attachment_id: id(2),
                expires_at: 1_793_000_030,
            },
        ),
        (
            "closeAgent",
            DaemonServerMessage::CloseAgent {
                request_id: id(4),
                pane_id: pane(2),
            },
        ),
        (
            "closeTerminal",
            DaemonServerMessage::CloseTerminal {
                request_id: id(5),
                pane_id: pane(1),
            },
        ),
        (
            "ensureStoredTerminal",
            DaemonServerMessage::EnsureStoredTerminal {
                request_id: id(23),
                pane_id: pane(1),
                source_pane_id: None,
                recovery_cwd: Some("e1.1.pane.recoveryCwd.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA".to_owned().try_into().unwrap()),
                rows: 24, cols: 80,
            },
        ),
        (
            "save_preview_address",
            DaemonServerMessage::PreviewState {
                request_id: id(60),
                bundle_id: id(61),
                action: stoa_protocol::PreviewStateAction::SetAddress {
                    pane_id: pane(3),
                    address: "http://localhost:5173/dashboard".into(),
                },
            },
        ),
        (
            "forget_preview_pane",
            DaemonServerMessage::PreviewState {
                request_id: id(62),
                bundle_id: Uuid::nil(),
                action: stoa_protocol::PreviewStateAction::ForgetPane { pane_id: pane(3) },
            },
        ),
        (
            "openFileDownload",
            DaemonServerMessage::OpenFileDownload {
                request_id: id(23),
                session_id: id(24),
                range: Some(ByteRange {
                    start: Some(100),
                    end: Some(199),
                }),
            },
        ),
        (
            "openFileDownload/minimal",
            DaemonServerMessage::OpenFileDownload {
                request_id: id(25),
                session_id: id(24),
                range: None,
            },
        ),
        (
            "openFileDownload/suffix",
            DaemonServerMessage::OpenFileDownload {
                request_id: id(26),
                session_id: id(24),
                range: Some(ByteRange {
                    start: None,
                    end: Some(500),
                }),
            },
        ),
        (
            "reconcileStoredState",
            DaemonServerMessage::ReconcileStoredState {
                terminals: vec![pane(1)],
                terminal_contexts: BTreeMap::from([(
                    pane(1), "e1.1.pane.recoveryCwd.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA".to_owned().try_into().unwrap(),
                )]),
                agents: vec![stoa_protocol::StoredAgentPaneInventory {
                    pane_id: pane(2),
                    content: stoa_protocol::StoredPaneContent {
                        structure: stoa_protocol::PaneStructure::RootAgent { session_bound: true },
                        sealed: Some("e1.1.pane.content.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA".to_owned().try_into().unwrap()),
                        session_tag: Some("t1.1.AAAAAAAAAAAAAAAAAAAAAA".to_owned().try_into().unwrap()),
                        subagent_tag: None,
                    },
                    recovery_cwd: None,
                }],
                inventory_sequence: GlobalSequence::new(41).unwrap(),
            },
        ),
        (
            "startMaintenance",
            DaemonServerMessage::StartMaintenance {
                operation_id: id(31),
                action: DaemonMaintenanceAction::Upgrade,
                target_version: Some("0.2.130".into()),
            },
        ),
        (
            "startMaintenance/restart",
            DaemonServerMessage::StartMaintenance {
                operation_id: id(32),
                action: DaemonMaintenanceAction::RestartAllHosts,
                target_version: None,
            },
        ),
        (
            "startMaintenance/restartAgentHosts",
            DaemonServerMessage::StartMaintenance {
                operation_id: id(33),
                action: DaemonMaintenanceAction::RestartAgentHosts,
                target_version: None,
            },
        ),
        (
            "startMaintenance/restartTerminalHost",
            DaemonServerMessage::StartMaintenance {
                operation_id: id(34),
                action: DaemonMaintenanceAction::RestartTerminalHost,
                target_version: None,
            },
        ),
        (
            "forceMoveAgentPane",
            DaemonServerMessage::ForceMoveAgentPane {
                request_id: id(35),
                pane_id: pane(2),
            },
        ),
        (
            "jobHook",
            DaemonServerMessage::JobHook {
                request_id: id(36),
                hook_id: "0123456789abcdef0123456789abcdef".into(),
                method: "POST".into(),
                headers: BTreeMap::from([("content-type".into(), "application/json".into())]),
                body_base64: "eyJldmVudCI6InB1c2gifQ==".into(),
                url: "https://stoa.example/api/hooks/00000000-0000-7000-8000-000000000001/0123456789abcdef0123456789abcdef".into(),
            },
        ),
        (
            "welcome",
            DaemonServerMessage::Welcome {
                protocol_major: PROTOCOL_MAJOR,
                heartbeat_interval_ms: 15_000,
                capabilities: vec!["daemonPowerV1".into(), "hostAgentsV1".into()],
            },
        ),
    ]
}

fn client_messages() -> Vec<(&'static str, ClientMessage)> {
    vec![
        (
            "hello",
            ClientMessage::Hello {
                client_id: ClientId::from_uuid(id(1)),
                versions: VersionRange::default(),
                capabilities: vec!["agentStatus".into(), "identityChanges".into()],
                resume_after: sequence(41),
            },
        ),
        (
            "hello/minimal",
            ClientMessage::Hello {
                client_id: ClientId::from_uuid(id(1)),
                versions: VersionRange::default(),
                capabilities: Vec::new(),
                resume_after: sequence(0),
            },
        ),
        (
            "ping",
            ClientMessage::Ping {
                nonce: "n1".into(),
                after_sequence: None,
            },
        ),
    ]
}

fn server_messages() -> Vec<(&'static str, ServerMessage)> {
    vec![
        (
            "sealedRuntime",
            ServerMessage::SealedRuntime {
                daemon_id: daemon(1),
                sealed: "e1.1.runtime.backgroundTasks.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
                    .to_owned()
                    .try_into()
                    .unwrap(),
                bundle_id: None,
                device_id: None,
            },
        ),
        (
            "agentStatus",
            ServerMessage::AgentStatus {
                status: AgentPaneStatus {
                    notification_cursor: None,
                    pane_id: pane(2),
                    state: AgentTurnState::Completed,
                    pending_question: true,
                    running_since: None,
                    pending_question_since: None,
                    completion_key: Some("turn-1".into()),
                    completion_turn_id: Some("turn-1".into()),
                    completed_at: None,
                    read: true,
                    handled: false,
                    notifications: AgentNotificationMode::All,
                    background_tasks: vec![AgentBackgroundTask {
                        id: "b1".into(),
                        kind: "local_bash".into(),
                        description: "Run the tests".into(),
                    }],
                    host_update: None,
                },
            },
        ),
        (
            "agentStatus/hostUpdate",
            ServerMessage::AgentStatus {
                status: AgentPaneStatus {
                    notification_cursor: None,
                    pane_id: pane(2),
                    state: AgentTurnState::Idle,
                    pending_question: false,
                    running_since: None,
                    pending_question_since: None,
                    completion_key: None,
                    completion_turn_id: None,
                    completed_at: None,
                    read: false,
                    handled: false,
                    notifications: AgentNotificationMode::All,
                    background_tasks: Vec::new(),
                    host_update: Some(AgentPaneHostUpdate {
                        generation: 98,
                        target_generation: 99,
                        compatible: true,
                        can_move: true,
                        resumable: true,
                    }),
                },
            },
        ),
        (
            "agentStatus/minimal",
            ServerMessage::AgentStatus {
                status: AgentPaneStatus {
                    notification_cursor: None,
                    pane_id: pane(2),
                    state: AgentTurnState::Running,
                    pending_question: false,
                    running_since: None,
                    pending_question_since: None,
                    completion_key: None,
                    completion_turn_id: None,
                    completed_at: None,
                    read: false,
                    handled: false,
                    notifications: AgentNotificationMode::All,
                    background_tasks: Vec::new(),
                    host_update: None,
                },
            },
        ),
        (
            "agentStatus/questionsOnly",
            ServerMessage::AgentStatus {
                status: AgentPaneStatus {
                    notification_cursor: None,
                    pane_id: pane(2),
                    state: AgentTurnState::Idle,
                    pending_question: false,
                    running_since: None,
                    pending_question_since: None,
                    completion_key: None,
                    completion_turn_id: None,
                    completed_at: None,
                    read: false,
                    handled: false,
                    notifications: AgentNotificationMode::Questions,
                    background_tasks: Vec::new(),
                    host_update: None,
                },
            },
        ),
        (
            "agentStatuses",
            ServerMessage::AgentStatuses {
                statuses: [
                    AgentTurnState::Idle,
                    AgentTurnState::Failed,
                    AgentTurnState::Interrupted,
                    AgentTurnState::Recovering,
                    AgentTurnState::Unavailable,
                ]
                .into_iter()
                .enumerate()
                .map(|(index, state)| AgentPaneStatus {
                    notification_cursor: None,
                    pane_id: pane(10 + index as u128),
                    state,
                    pending_question: false,
                    running_since: None,
                    pending_question_since: None,
                    completion_key: None,
                    completion_turn_id: None,
                    completed_at: None,
                    read: false,
                    handled: false,
                    notifications: AgentNotificationMode::All,
                    background_tasks: Vec::new(),
                    host_update: None,
                })
                .collect(),
            },
        ),
        ("changeBatch", change_batch()),
        (
            "changeBatch/withoutMutation",
            ServerMessage::ChangeBatch {
                batch: ChangeBatch {
                    sequence: sequence(43),
                    mutation_id: None,
                    changes: vec![AggregateChange::Replace {
                        aggregate: AggregateRef::Daemon { id: daemon(1) },
                        revision: revision(5),
                        value: AggregateValue::Daemon {
                            value: DaemonProjection {
                                id: daemon(1),
                                name: name("Studio"),
                                revision: revision(5),
                                status: DaemonConnectionStatus::Offline,
                                sleeping: false,
                                last_seen_at: None,
                            },
                        },
                    }],
                },
            },
        ),
        (
            "daemonStatus",
            ServerMessage::DaemonStatus {
                daemon_id: daemon(1),
                status: DaemonConnectionStatus::Reconnecting,
                sleeping: true,
                last_seen_at: Some("2026-10-27T09:00:00Z".into()),
            },
        ),
        (
            "daemonStatus/minimal",
            ServerMessage::DaemonStatus {
                daemon_id: daemon(1),
                status: DaemonConnectionStatus::Reconnecting,
                sleeping: false,
                last_seen_at: None,
            },
        ),
        (
            "error",
            ServerMessage::Error {
                code: "unauthorized".into(),
                message: "Sign in again".into(),
            },
        ),
        (
            "hostJobsSummary",
            ServerMessage::HostJobsSummary {
                daemon_id: daemon(1),
                summary: host_jobs_summary(),
            },
        ),
        (
            "pendingInstallsChanged",
            ServerMessage::PendingInstallsChanged {
                daemon_id: Some(daemon(1)),
            },
        ),
        (
            "pendingInstallsChanged/newHost",
            ServerMessage::PendingInstallsChanged { daemon_id: None },
        ),
        ("identitiesChanged", ServerMessage::IdentitiesChanged),
        (
            "versionsChanged",
            ServerMessage::VersionsChanged {
                daemon_id: Some(daemon(1)),
            },
        ),
        (
            "versionsChanged/releases",
            ServerMessage::VersionsChanged { daemon_id: None },
        ),
        (
            "hostKeysChanged",
            ServerMessage::HostKeysChanged {
                daemon_id: daemon(1),
            },
        ),
        ("pong", ServerMessage::Pong { nonce: "n1".into() }),
        (
            "snapshotRequired",
            ServerMessage::SnapshotRequired {
                sequence: sequence(44),
            },
        ),
        (
            "welcome",
            ServerMessage::Welcome {
                protocol_major: PROTOCOL_MAJOR,
                sequence: sequence(42),
                oldest_replay_sequence: sequence(3),
            },
        ),
    ]
}

/// A batch that replaces one aggregate of each kind, a Tab holding every Pane content, and
/// deletes a Tab.
fn change_batch() -> ServerMessage {
    let workspace = WorkspaceId::from_uuid(id(100));
    let tab = TabId::from_uuid(id(101));
    let contents = [
        PaneContent::Terminal,
        PaneContent::Git {
            path: "/work".into(),
        },
        PaneContent::RootAgent {
            provider: "codex".into(),
            provider_session_id: Some("thread".into()),
            origin: None,
        },
        PaneContent::SubagentProjection {
            parent_pane_id: pane(3),
            provider: "codex".into(),
            provider_subagent_id: "child".into(),
        },
        PaneContent::Work {
            source_pane_id: pane(3),
            provider: "codex".into(),
            cwd: "/work".into(),
            target: json!({"kind": "file", "path": "/work/README.md"}),
        },
        PaneContent::Browser {
            host_preview: true,
            url: "http://localhost:3000".into(),
        },
        PaneContent::RootAgent {
            provider: "claude".into(),
            provider_session_id: None,
            origin: None,
        },
    ];
    let panes = contents
        .into_iter()
        .enumerate()
        .map(|(index, content)| {
            let id = pane(1 + index as u128);
            (id, Pane { id, content })
        })
        .collect::<BTreeMap<_, _>>();
    // Each Pane once, split off in turn along alternating axes.
    let mut ids = panes.keys().rev().copied();
    let last = LayoutNode::Leaf {
        pane_id: ids.next().expect("the Tab has Panes"),
    };
    let layout = ids
        .enumerate()
        .fold(last, |second, (depth, pane_id)| LayoutNode::Split {
            axis: if depth % 2 == 0 {
                SplitAxis::Vertical
            } else {
                SplitAxis::Horizontal
            },
            ratio: 2_000 + 1_000 * depth as u16,
            first: Box::new(LayoutNode::Leaf { pane_id }),
            second: Box::new(second),
        });
    ServerMessage::ChangeBatch {
        batch: ChangeBatch {
            sequence: sequence(42),
            mutation_id: Some(MutationId::from_uuid(id(102))),
            changes: vec![
                AggregateChange::Replace {
                    aggregate: AggregateRef::WorkspaceIndex,
                    revision: revision(3),
                    value: AggregateValue::WorkspaceIndex {
                        value: WorkspaceIndex {
                            revision: revision(3),
                            workspace_ids: vec![workspace],
                        },
                    },
                },
                AggregateChange::Replace {
                    aggregate: AggregateRef::Daemon { id: daemon(1) },
                    revision: revision(4),
                    value: AggregateValue::Daemon {
                        value: DaemonProjection {
                            id: daemon(1),
                            name: name("Studio"),
                            revision: revision(4),
                            status: DaemonConnectionStatus::Online,
                            sleeping: true,
                            last_seen_at: Some("2026-10-27T09:00:00Z".into()),
                        },
                    },
                },
                AggregateChange::Replace {
                    aggregate: AggregateRef::Workspace { id: workspace },
                    revision: revision(6),
                    value: AggregateValue::Workspace {
                        value: Workspace {
                            forked: false,
                            id: workspace,
                            daemon_id: daemon(1),
                            name: name("Stoa"),
                            revision: revision(6),
                            tab_ids: vec![tab],
                        },
                    },
                },
                AggregateChange::Replace {
                    aggregate: AggregateRef::Tab { id: tab },
                    revision: revision(9),
                    value: AggregateValue::Tab {
                        value: Tab {
                            forked: false,
                            id: tab,
                            workspace_id: workspace,
                            name: name("Main"),
                            revision: revision(9),
                            panes,
                            layout,
                        },
                    },
                },
                AggregateChange::Delete {
                    aggregate: AggregateRef::Tab {
                        id: TabId::from_uuid(id(103)),
                    },
                    revision: revision(12),
                },
            ],
        },
    }
}

fn git_network(action: GitNetworkAction) -> GitQuery {
    GitQuery::Network {
        action,
        operation_id: id(214),
        expected_head: "a1b2c3d".into(),
        expected_branch: "main".into(),
    }
}

fn host_agent_inventory() -> HostAgentInventory {
    HostAgentInventory {
        agents: vec![
            HostAgent {
                cli: None,
                id: "codex".into(),
                label: "Codex".into(),
                enabled: true,
                available: true,
                custom: false,
                command: Vec::new(),
                error: None,
                error_text: None,
            },
            HostAgent {
                cli: None,
                id: "acp-gemini".into(),
                label: "Gemini".into(),
                enabled: false,
                available: false,
                custom: true,
                command: vec!["gemini".into(), "--acp".into()],
                error: Some("gemini was not found on PATH".into()),
                error_text: None,
            },
            HostAgent {
                cli: None,
                id: "work".into(),
                label: "Work".into(),
                enabled: true,
                available: false,
                custom: true,
                command: Vec::new(),
                error: Some("Work extends missing, which this Host doesn't know.".into()),
                error_text: Some(AgentText {
                    kind: "daemonAgents.agents.baseMissingEntry".into(),
                    params: BTreeMap::from([
                        ("base".into(), "missing".into()),
                        ("label".into(), "Work".into()),
                    ]),
                }),
            },
        ],
        search_path_error: Some("login shell timed out".into()),
        titles: host_titles(),
    }
}

fn host_titles() -> HostTitles {
    HostTitles {
        enabled: true,
        agent: "claude".into(),
        model: Some("haiku".into()),
        effort: Some("low".into()),
    }
}

fn conversation_agent() -> ConversationAgent {
    ConversationAgent {
        provider: "codex".into(),
        model: Some("gpt-5.6-luna".into()),
        effort: Some("low".into()),
    }
}

fn host_jobs_summary() -> HostJobsSummary {
    HostJobsSummary {
        total: 2,
        enabled: 1,
        running: 1,
        failed: 0,
        invalid: 1,
    }
}

fn gate_unchanged() -> stoa_protocol::LocalizedText {
    stoa_protocol::LocalizedText {
        key: "daemon.jobs.skip.gateUnchanged".into(),
        params: Default::default(),
        text: "The gate's output hasn't changed.".into(),
    }
}

fn host_job_summary() -> HostJobSummary {
    HostJobSummary {
        id: id(60),
        name: "Daily PR Review".into(),
        enabled: true,
        path: "/Users/dev/.config/stoa/jobs/daily-pr-review.md".into(),
        triggers: vec!["cron: 0 9 * * 1-5 (Asia/Seoul)".into()],
        has_gate: true,
        target: "open:claude".into(),
        pane_id: Some(pane(2)),
        cwd: Some("/work/repo".into()),
        workspace: Some("Reviews".into()),
        next_run_at: Some("2026-10-28T09:00:00+09:00".into()),
        last_run_at: Some("2026-10-27T09:00:00+09:00".into()),
        last_run_state: Some("skipped".into()),
        last_run_summary: Some("The gate's output hasn't changed.".into()),
        last_run_summary_localized: Some(gate_unchanged()),
        last_run_error: None,
        last_run_error_localized: None,
        active_runs: 0,
        total_runs: 4,
    }
}

fn host_jobs_list_response() -> HostJobsResponse {
    HostJobsResponse::List {
        jobs_dir: "/Users/dev/.config/stoa/jobs".into(),
        jobs: vec![host_job_summary()],
        invalid: vec![HostInvalidJobFile {
            path: "/Users/dev/.config/stoa/jobs/broken.md".into(),
            error: "missing closing `---`".into(),
        }],
    }
}

fn host_jobs_show_response() -> HostJobsResponse {
    HostJobsResponse::Show {
        detail: Box::new(HostJobDetail {
            job: host_job_summary(),
            target_kind: "open".into(),
            agent: Some("claude".into()),
            model: None,
            mode: None,
            effort: None,
            isolation: None,
            command: None,
            overlap: "skip".into(),
            daily_limit: Some(20),
            max_runs: None,
            expires_at: None,
            gate: Some(HostJobGateConfig {
                command: "gh pr list --json number --jq 'length'".into(),
                when: "changed".into(),
                cwd: None,
                timeout: None,
            }),
            gate_state: Some(HostJobGateState {
                last_checked_at: Some("2026-10-27T09:00:00+09:00".into()),
                last_outcome: Some("skipped".into()),
            }),
            webhook_auth: None,
            body: "열린 PR 중 새 코멘트가 달린 것만 요약해줘.".into(),
            recent_runs: vec![
                HostJobRun {
                    id: id(67),
                    job_id: id(60),
                    run_number: 4,
                    trigger_kind: "schedule".into(),
                    trigger_detail: None,
                    target_kind: "open".into(),
                    state: "skipped".into(),
                    pane_id: None,
                    workspace_id: None,
                    tab_id: None,
                    cwd: Some("/work/repo".into()),
                    worktree_path: None,
                    exit_code: None,
                    summary: Some("The gate's output hasn't changed.".into()),
                    summary_localized: Some(gate_unchanged()),
                    error: None,
                    error_localized: None,
                    started_at: "2026-10-27T09:00:00+09:00".into(),
                    finished_at: Some("2026-10-27T09:00:01+09:00".into()),
                },
                HostJobRun {
                    id: id(68),
                    job_id: id(60),
                    run_number: 3,
                    trigger_kind: "manual".into(),
                    trigger_detail: None,
                    target_kind: "command".into(),
                    state: "failed".into(),
                    pane_id: None,
                    workspace_id: None,
                    tab_id: None,
                    cwd: Some("/work/repo".into()),
                    worktree_path: None,
                    exit_code: Some(2),
                    summary: None,
                    summary_localized: None,
                    error: Some("The command exited with code 2.".into()),
                    error_localized: Some(stoa_protocol::LocalizedText {
                        key: "daemon.jobs.run.commandExited".into(),
                        params: [("code".to_owned(), "2".to_owned())].into(),
                        text: "The command exited with code 2.".into(),
                    }),
                    started_at: "2026-10-26T09:00:00+09:00".into(),
                    finished_at: Some("2026-10-26T09:00:04+09:00".into()),
                },
            ],
        }),
    }
}

fn identity_view() -> IdentityView {
    IdentityView {
        id: id(6),
        title: Some("Stoa".into()),
        description: Some("Wire cleanup".into()),
        manual_title: None,
        native_title: Some("Login fix".into()),
        native_title_named: true,
        revision: 2,
    }
}

fn conversation_view() -> ConversationView {
    ConversationView {
        workspace_id: Some(WorkspaceId::from_uuid(id(85))),
        tab_id: Some(TabId::from_uuid(id(86))),
        pane_id: Some(pane(7)),
    }
}

fn id(value: u128) -> Uuid {
    Uuid::from_u128(0x0190_0000_0000_7000_8000_0000_0000_0000 + value)
}

fn pane(value: u128) -> PaneId {
    PaneId::from_uuid(id(0x1000 + value))
}

fn daemon(value: u128) -> DaemonId {
    DaemonId::from_uuid(id(0x2000 + value))
}

fn name(value: &str) -> Name {
    Name::new(value).expect("a valid name")
}

fn revision(value: u64) -> Revision {
    Revision::new(value).expect("a JSON-safe revision")
}

fn sequence(value: u64) -> GlobalSequence {
    GlobalSequence::new(value).expect("a JSON-safe sequence")
}

fn decode<T: DeserializeOwned>(value: Value) -> T {
    serde_json::from_value(value).expect("the message decodes")
}

/// Pins each sample with [`Golden`] and checks that every variant of `T` has one.
fn check<T>(file: &'static str, samples: Vec<(&'static str, T)>)
where
    T: Serialize + DeserializeOwned + PartialEq + Debug,
{
    let mut golden = Golden::open(file);
    for (name, sample) in &samples {
        golden.pin(name, sample);
    }
    golden.finish();
    every_variant_sampled::<T>(file, "type", samples.iter().map(|(_, sample)| sample));
}

/// Fails unless the `tag` of some sample names each variant of `T`.
fn every_variant_sampled<'a, T>(file: &str, tag: &str, samples: impl Iterator<Item = &'a T>)
where
    T: Serialize + DeserializeOwned + 'a,
{
    let variants = variants::<T>(tag);
    let sampled = samples
        .map(|sample| {
            let value = serde_json::to_value(sample).expect("the sample encodes");
            value[tag].as_str().expect("a tagged sample").to_owned()
        })
        .collect::<BTreeSet<_>>();
    assert!(
        sampled.iter().all(|value| variants.contains(value)),
        "{file}: could not read the variants of the type: {variants:?}"
    );
    let unsampled = variants.difference(&sampled).collect::<Vec<_>>();
    assert!(
        unsampled.is_empty(),
        "{file}: variants without a sample: {unsampled:?}"
    );
}

/// One golden file in `tests/wire/`: a JSON object from sample name to that sample's JSON.
struct Golden {
    file: &'static str,
    checked_in: BTreeMap<String, Value>,
    pinned: BTreeMap<String, Value>,
}

impl Golden {
    fn open(file: &'static str) -> Self {
        let checked_in = if updating() {
            BTreeMap::new()
        } else {
            let text = std::fs::read_to_string(Self::path(file))
                .unwrap_or_else(|error| panic!("{file}: {error}; set {UPDATE}=1"));
            serde_json::from_str(&text).expect("golden JSON parses")
        };
        Self {
            file,
            checked_in,
            pinned: BTreeMap::new(),
        }
    }

    fn path(file: &str) -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/wire")
            .join(file)
    }

    /// `sample` must encode to the JSON checked in as `name`, and that JSON must decode back to
    /// `sample`.
    fn pin<T>(&mut self, name: &str, sample: &T)
    where
        T: Serialize + DeserializeOwned + PartialEq + Debug,
    {
        let file = self.file;
        let encoded = serde_json::to_value(sample).expect("the sample encodes");
        let expected = if updating() {
            encoded.clone()
        } else {
            self.checked_in.get(name).cloned().unwrap_or_else(|| {
                panic!(
                    "{file}: `{name}` has no golden JSON; set {UPDATE}=1 after an intended change"
                )
            })
        };
        assert_eq!(
            encoded, expected,
            "{file}: `{name}` changed its wire JSON; set {UPDATE}=1 after an intended change"
        );
        let decoded: T = serde_json::from_value(expected).unwrap_or_else(|error| {
            panic!("{file}: `{name}` golden JSON does not decode: {error}")
        });
        assert_eq!(
            &decoded, sample,
            "{file}: `{name}` decodes to another value"
        );
        assert!(
            self.pinned.insert(name.to_owned(), encoded).is_none(),
            "{file}: `{name}` is pinned twice"
        );
    }

    /// Writes the file when updating; otherwise fails on checked-in JSON no sample pinned.
    fn finish(self) {
        let file = self.file;
        if updating() {
            let text = serde_json::to_string_pretty(&self.pinned).expect("golden JSON encodes");
            std::fs::write(Self::path(file), format!("{text}\n")).expect("golden JSON is writable");
            return;
        }
        let stale = self
            .checked_in
            .keys()
            .filter(|name| !self.pinned.contains_key(*name))
            .collect::<Vec<_>>();
        assert!(
            stale.is_empty(),
            "{file}: golden JSON without a sample {stale:?}; set {UPDATE}=1 after an intended change"
        );
    }
}

fn updating() -> bool {
    std::env::var_os(UPDATE).is_some()
}

/// The `tag` value of every variant, as listed by the error serde returns for a tag it does not
/// know: "unknown variant `-`, expected one of `a`, `b`" (or "expected `a` or `b`").
fn variants<T: DeserializeOwned>(tag: &str) -> BTreeSet<String> {
    let error = serde_json::from_value::<T>(json!({ tag: "-" }))
        .err()
        .expect("no variant is tagged `-`")
        .to_string();
    let (_, expected) = error
        .split_once("expected")
        .unwrap_or_else(|| panic!("serde lists no expected variants: {error}"));
    expected
        .split('`')
        .skip(1)
        .step_by(2)
        .map(str::to_owned)
        .collect()
}

fn agent_search_result() -> AgentSearchResult {
    AgentSearchResult {
        panes: vec![AgentSearchPane {
            pane_id: pane(3),
            excerpts: vec!["…ingress-nginx를 Gateway로 전환…".into()],
        }],
        sessions: vec![AgentSearchSession {
            provider: "codex".into(),
            session_id: "01a203fe-ed12-7e42-a924-9696d2dae631".into(),
            excerpts: vec!["무선 게임 컨트롤러를 추천해줘".into()],
        }],
    }
}
