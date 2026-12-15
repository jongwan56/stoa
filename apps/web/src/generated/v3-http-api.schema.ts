// Generated from Rust protocol schema. Do not edit.


/**
 * Every other HTTP request and response body Web sends or reads. Web casts them without a
 * validator; bodies with a root of their own (bootstrap, mutation, Agent route, Git result) are
 * not repeated.
 */
export type HttpApiBody = (HostKeyView | KeyResetView | HostRpcRequest | HostRpcResult | DeviceEncryptionKey | SelfKeyEnvelope | PairHelloRequest | PairAccept | HostDeliveryRequest | AccessActivity | AccessDeviceList | AccessDeviceUpdate | AccessInvite | AccessInviteRequest | AccessRedeemRequest | AccessRedeemResult | AgentOutcomeHandle | AgentOutcomeRead | AgentPaneNotificationsUpdate | AgentSearchRequest | AgentSearchResult | AppHandoff | AuthStatus | ClientInstallationReceipt | ClientInstallationRequest | ClosedItemSearchRequest | ClosedItemSearchResult | ClosedItemSummary | StoredClosedItem | DaemonMaintenance | DaemonMaintenanceRequest | ErrorResponse | HostAgentInventory | HostAgentsRequest | HostJobsRequest | GitQueryRequest | ConversationRequest | ConversationState | ConversationEvent | HostJobsResponse | HostPreviewOpenRequest | HostPreviewSession | PreviewAddress | SavePreviewAddress | IdentityRename | IdentityRenameReceipt | IdentityView | StoredIdentityView | BootstrapSnapshot | InstallSessionPollResponse | InstallSessionSummary | InstallApprovalRequest | AccessInvitePreviewRequest | AccessInvitePreview | InstallApproval | DeviceMessageRequest | DeviceMessageList | MutationReceipt | PaneShareCreateRequest | PaneShareCreated | PaneShareList | Releases | ShareForkOpened | ShareOpenRequest | ShareOpenResult | ShareView | TerminalRouteDescriptor | TerminalRouteRequest | Versions)
export type EnvelopeSource = ("pair" | "introduce" | "self")
export type KeyGenerationState = ("prepared" | "active" | "retiring" | "retired" | "abandoned")
export type KeyResetState = ("pending" | "denied" | "expired" | "superseded" | "completed")
export type HostRpcKind = ("gitQuery" | "hostAgents" | "hostJobs" | "searchAgents" | "searchClosedItems" | "conversation" | "previewAddress" | "openTerminalWebRtc" | "preparePane" | "captureClosedContexts" | "agentServers")
/**
 * An opaque, versioned value. Only endpoints have the key to authenticate its contents.
 */
export type Sealed = string
/**
 * Which notifications a Root Agent Pane delivers to Desktop and Android devices.
 * `All` delivers every attention event; `Questions` delivers only permission and question
 * requests while keeping completion, new-response and error notifications quiet.
 */
export type AgentNotificationMode = ("all" | "questions")
export type AccessDeviceKind = ("device" | "temporary")
/**
 * A `daemon` invite lets a device use one Daemon; a `device` invite adds a device to the
 * inviter's own devices, which use the same Daemons.
 */
export type AccessInviteKind = ("daemon" | "device")
export type ClientInstallationStatus = ("registered" | "revoked")
export type ClosedItemKind = ("workspace" | "tab" | "pane")
export type ClosedPaneKind = (("agent" | "subagent" | "terminal" | "git" | "browser") | "file" | "files" | "fork")
export type DaemonMaintenanceAction = ("upgrade" | "restartDaemon" | "restartAllHosts" | "restartAgentHosts" | "restartTerminalHost")
export type MaintenanceErrorCode = ("maintenance_busy" | "maintenance_failed")
export type DaemonMaintenanceState = ("running" | "succeeded" | "failed")
/**
 * A change to a Host's agents from Stoa's settings.
 */
export type HostAgentsAction = ({
type: "refresh"
[k: string]: unknown
} | {
expected: HostCli
id: string
type: "updateCli"
[k: string]: unknown
} | {
enabled: boolean
id: string
type: "setEnabled"
[k: string]: unknown
} | {
command: string[]
label: string
type: "addCustom"
[k: string]: unknown
} | {
id: string
type: "remove"
[k: string]: unknown
} | {
titles: HostTitles1
type: "setTitles"
[k: string]: unknown
})
/**
 * Action sent from the Web jobs status board to a connected Host.
 */
export type HostJobsAction = ({
type: "list"
[k: string]: unknown
} | {
jobId: string
type: "show"
[k: string]: unknown
} | {
enabled: boolean
jobId: string
type: "setEnabled"
[k: string]: unknown
} | {
jobId: string
skipGate?: boolean
type: "run"
[k: string]: unknown
} | {
jobId: string
type: "delete"
[k: string]: unknown
})
export type GitQuery = ({
limit: number
type: "history"
[k: string]: unknown
} | {
oid: string
type: "commit"
[k: string]: unknown
} | {
type: "changes"
[k: string]: unknown
} | {
limit: number
type: "workbench"
[k: string]: unknown
} | {
revision: GitRevision
type: "files"
[k: string]: unknown
} | {
path: string
revision: GitRevision
type: "fileDiff"
[k: string]: unknown
} | {
action: GitNetworkAction
expectedBranch: string
expectedHead: string
operationId: string
type: "network"
[k: string]: unknown
})
export type GitRevision = ({
oid: string
type: "commit"
[k: string]: unknown
} | {
type: "staged"
[k: string]: unknown
} | {
type: "unstaged"
[k: string]: unknown
})
export type GitNetworkAction = ("fetch" | "pull" | "push")
/**
 * What a device asks of the person's conversation on a Host.
 */
export type ConversationAction = ({
type: "read"
[k: string]: unknown
} | {
/**
 * The agent, model and effort for a conversation that has not begun; its first entry
 * fixes them. Refused for a begun conversation unless it is the one it runs on.
 */
agent?: (ConversationAgent | null)
text: string
type: "send"
/**
 * What the sending device shows, so "this" and "here" have a meaning.
 */
view?: (ConversationView | null)
[k: string]: unknown
} | {
type: "stop"
[k: string]: unknown
} | {
type: "clear"
[k: string]: unknown
} | {
type: "history"
[k: string]: unknown
} | {
conversationId: string
type: "open"
[k: string]: unknown
} | {
/**
 * As in `send`; voice needs Codex.
 */
agent?: (ConversationAgent | null)
sdp: string
sessionId: string
type: "voiceStart"
view?: (ConversationView | null)
[k: string]: unknown
} | {
sessionId: string
type: "view"
view: ConversationView
[k: string]: unknown
} | {
sessionId: string
type: "voiceStop"
[k: string]: unknown
} | {
type: "agents"
[k: string]: unknown
})
/**
 * Who wrote a conversation entry.
 */
export type ConversationRole = ("user" | "assistant" | "activity")
/**
 * A change in the conversation, sent to every device of the person.
 */
export type ConversationEvent = ({
agent?: (ConversationAgent | null)
entry: ConversationEntry
type: "entry"
[k: string]: unknown
} | {
id: string
text: string
type: "delta"
[k: string]: unknown
} | {
running: boolean
type: "running"
[k: string]: unknown
} | {
paneId: string
type: "showPane"
[k: string]: unknown
} | {
message: string
/**
 * The Host sentence `message` is, which each device renders in its own language.
 */
messageText?: (AgentText | null)
type: "error"
[k: string]: unknown
} | {
type: "cleared"
[k: string]: unknown
} | {
conversationId: string
type: "opened"
[k: string]: unknown
} | {
type: "voice"
voice?: (ConversationVoice | null)
[k: string]: unknown
})
/**
 * Response returned by a Host for a `HostJobsAction`.
 */
export type HostJobsResponse = ({
invalid?: HostInvalidJobFile[]
jobs?: HostJobSummary[]
jobsDir: string
type: "list"
[k: string]: unknown
} | {
detail: HostJobDetail
type: "show"
[k: string]: unknown
} | {
job: HostJobSummary
type: "setEnabled"
[k: string]: unknown
} | {
run: HostJobRun
type: "run"
[k: string]: unknown
} | {
jobId: string
type: "delete"
[k: string]: unknown
})
export type AgentTurnState = ("idle" | "running" | "completed" | "failed" | "interrupted" | "recovering" | "unavailable")
export type Revision = number
export type DaemonConnectionStatus = ("online" | "reconnecting" | "offline")
export type GlobalSequence = number
export type LayoutNode = ({
paneId: string
type: "leaf"
[k: string]: unknown
} | {
axis: SplitAxis
first: LayoutNode
ratio: number
second: LayoutNode
type: "split"
[k: string]: unknown
})
export type SplitAxis = ("horizontal" | "vertical")
/**
 * An opaque, versioned equality tag.
 */
export type SealedTag = string
export type PaneStructure = ({
hostPreview?: boolean
sourcePaneId: string
type: "work"
[k: string]: unknown
} | {
hostPreview: boolean
type: "browser"
[k: string]: unknown
} | {
type: "git"
[k: string]: unknown
} | {
type: "terminal"
[k: string]: unknown
} | {
sessionBound: boolean
type: "rootAgent"
[k: string]: unknown
} | {
parentPaneId: string
type: "subagentProjection"
[k: string]: unknown
})
export type InstallSessionPollResponse = ({
status: "pending"
[k: string]: unknown
} | {
credential: string
daemonId: string
name: Name
/**
 * The device that approved the Host from its link, which pairs with it.
 */
pairing?: (InstallPairing | null)
status: "approved"
[k: string]: unknown
} | {
status: "denied"
[k: string]: unknown
} | {
status: "expired"
[k: string]: unknown
})
export type Name = string
/**
 * What one of a person's devices sends another directly: a sibling confirmation, or a sibling's
 * delivery of one Host (`docs/architecture/e2e.md#verified-siblings`).
 */
export type DeviceMessageKind = ("link" | "ring")
export type MutationReceipt = ({
revisions: AggregateRevision[]
sequence: GlobalSequence
status: "applied"
[k: string]: unknown
} | {
revisions: AggregateRevision[]
sequence: GlobalSequence
status: "duplicate"
[k: string]: unknown
} | {
conflicts: RevisionConflict[]
status: "conflict"
[k: string]: unknown
} | {
code: string
message: string
status: "rejected"
[k: string]: unknown
})
export type AggregateRef = ({
type: "workspaceIndex"
[k: string]: unknown
} | {
id: string
type: "daemon"
[k: string]: unknown
} | {
id: string
type: "workspace"
[k: string]: unknown
} | {
id: string
type: "tab"
[k: string]: unknown
})
/**
 * How long a share link lasts.
 */
export type PaneShareLifetime = ("hour" | "day" | "week" | "month")
/**
 * What a share link lets its guests do.
 */
export type PaneShareMode = ("read" | "write")
export type ReleasePlatform = ("macos-arm64" | "macos-x64" | "linux-arm64" | "linux-x64" | "windows-x64" | "android")
export type ReleaseProduct = ("daemon" | "desktop" | "android")
export type ShareOpenResult = ({
shareId: string
status: "opened"
[k: string]: unknown
} | {
status: "nameRequired"
[k: string]: unknown
})
/**
 * A long-lived process the Daemon supervises. Replacing one ends the work it keeps alive.
 */
export type DaemonHostKind = ("other" | "agent" | "provider" | "terminal")
export type DaemonHostUpdate = ("current" | "automatic" | "deferred" | "unknown")
export type DaemonHostWaitReason = ("preparing" | "turn" | "background" | "request" | "notResumable" | "rewind" | "openPanes" | "incompatiblePanes" | "hostLimit" | "unknown")
/**
 * How a Daemon's version compares with the newest release. `unknown` means a version or the
 * release is missing or not semver.
 */
export type DaemonUpdateState = ("available" | "current" | "ahead" | "unknown")

export interface HostKeyView {
generationFloor?: number
generations: HostKeyGeneration[]
identityKey?: (string | null)
keysMissing: boolean
rotationPending: boolean
[k: string]: unknown
}
export interface HostKeyGeneration {
commitment: string
envelope?: (string | null)
envelopeSource?: (EnvelopeSource | null)
g: number
previousActive: number
removalRevision: string
signature: string
state: KeyGenerationState
[k: string]: unknown
}
export interface KeyResetView {
closedItemCount: number
nextGeneration: number
resetId: string
state: KeyResetState
workspaceCount: number
[k: string]: unknown
}
export interface HostRpcRequest {
kind: HostRpcKind
paneId?: (string | null)
requestId: string
sealed: Sealed
}
export interface HostRpcResult {
requestId: string
sealed: Sealed
}
export interface DeviceEncryptionKey {
encryptionKey: string
intentId: string
[k: string]: unknown
}
export interface SelfKeyEnvelope {
envelope: string
g: number
intentId: string
[k: string]: unknown
}
export interface PairHelloRequest {
deviceId: string
encryptionKey: string
intentId: string
inviteId: string
macD: string
nonceD: string
refreshAfter?: (string | null)
[k: string]: unknown
}
export interface PairAccept {
deviceId: string
generations: PairGeneration[]
identityKey: string
inviteId: string
macH: string
nonceH: string
removalRevision: string
[k: string]: unknown
}
export interface PairGeneration {
commitment: string
envelope: string
g: number
previousActive: number
removalRevision: string
signature: string
[k: string]: unknown
}
export interface HostDeliveryRequest {
intentId: string
sealed: Sealed
[k: string]: unknown
}
/**
 * Web sends this when the person actually uses the device, at most every few minutes. Devices
 * that go unused lapse. `paneId` names the Agent Pane they just asked for work, whose
 * notifications then go to their devices.
 */
export interface AccessActivity {
paneId?: (string | null)
[k: string]: unknown
}
export interface AccessDeviceList {
devices: AccessDevice[]
[k: string]: unknown
}
/**
 * A device that may use a Daemon.
 */
export interface AccessDevice {
/**
 * The default for a new Agent Pane, shared by the asking person's devices.
 */
agentNotificationDefault?: (AgentNotificationDefault | null)
createdAt: string
/**
 * The device asking.
 */
current: boolean
encryptionKey?: (string | null)
id: string
kind: AccessDeviceKind
lastActiveAt: string
name: string
/**
 * Gets every Agent notification of its Daemons, not only for its person's requests.
 */
notifyAll?: boolean
/**
 * One of the asking device's own devices.
 */
own: boolean
/**
 * The display name of the person the device belongs to, if they gave one.
 */
personName?: (string | null)
[k: string]: unknown
}
export interface AgentNotificationDefault {
mode: AgentNotificationMode
revision: number
[k: string]: unknown
}
/**
 * Changes the asking device: its name, whether it gets every Agent notification, or the display
 * name or new Agent Pane notification default of its person.
 */
export interface AccessDeviceUpdate {
/**
 * The new mode and the revision it was edited against.
 */
agentNotificationDefault?: (AgentNotificationDefault | null)
name?: (string | null)
notifyAll?: (boolean | null)
/**
 * The person's display name; only a remembered device may set it.
 */
personName?: (string | null)
[k: string]: unknown
}
/**
 * A one-time invitation. `url` opens the Server's registration page with the code.
 */
export interface AccessInvite {
code: string
expiresAt: string
inviteId: string
url: string
[k: string]: unknown
}
export interface AccessInviteRequest {
/**
 * The Daemon a `daemon` invite opens.
 */
daemonId?: (string | null)
/**
 * The Web Host invitation's durable issuance ID, also used as its invitation ID.
 */
intentId?: (string | null)
/**
 * A separate random issuance token. It never goes in the invite link.
 */
issueToken?: (string | null)
kind: AccessInviteKind
ring?: (string | null)
/**
 * The Hosts whose key material is in a device invitation's opaque ring.
 */
ringHostIds?: (string[] | null)
verifier: string
[k: string]: unknown
}
export interface AccessRedeemRequest {
code: string
deviceName: string
encryptionKey?: (string | null)
intentId?: (string | null)
/**
 * The name of the person a Host invitation brings in. A new person must give one; the Server
 * answers `person_name_required` without using the invitation otherwise.
 */
personName?: (string | null)
redeemProof?: (string | null)
/**
 * Keep this device registered. Otherwise its access ends with the browser window or two
 * idle hours.
 */
remember?: boolean
[k: string]: unknown
}
export interface AccessRedeemResult {
/**
 * Every Daemon the device may use now.
 */
daemonIds: string[]
deviceId: string
/**
 * An already registered device joined the inviter's person with a device invitation.
 */
joined?: boolean
pairing?: (RedeemedPairing | null)
/**
 * The name of the person the device belongs to now, if they have one.
 */
personName?: (string | null)
ring?: (string | null)
[k: string]: unknown
}
export interface RedeemedPairing {
daemonId: string
inviteId: string
[k: string]: unknown
}
/**
 * `POST /api/panes/{id}/agent-outcome`: the user is done with the Agent Pane's finished, failed or
 * interrupted turn `completion_key`, or takes that back. Handling also reads it. The Server answers with the
 * Pane's new status, and `409` once a newer turn replaced that one.
 */
export interface AgentOutcomeHandle {
completionKey: string
handled: boolean
}
/**
 * `POST /api/panes/{id}/agent-outcome/read`: marks the Agent Pane's finished, failed or
 * interrupted turn `completion_key` read or unread for the requesting person. Marking read also
 * recalls that person's notifications for the Pane; marking unread clears `handled` without
 * sending new OS notifications. Answers with the Pane's personalized status, or `409` once a
 * newer turn replaced that one.
 */
export interface AgentOutcomeRead {
completionKey: string
read: boolean
}
/**
 * `POST /api/panes/{id}/notifications` and `POST /api/daemons/{id}/agent-panes/{pane_id}/notifications`:
 * changes which notifications a Root Agent Pane delivers to Desktop and Android devices.
 */
export interface AgentPaneNotificationsUpdate {
notifications: AgentNotificationMode
}
/**
 * `POST /api/daemons/{id}/agent-search`: the words to look for in the Host's open Agent
 * conversations.
 */
export interface AgentSearchRequest {
query: string
}
/**
 * What a Host found: each Agent Pane whose conversation holds a word of the query.
 */
export interface AgentSearchResult {
panes: AgentSearchPane[]
/**
 * The agent sessions, open or closed, whose kept requests and final answers hold a word of
 * the query. A Daemon that keeps none sends none.
 */
sessions?: AgentSearchSession[]
[k: string]: unknown
}
export interface AgentSearchPane {
/**
 * The stretches of the user's requests and the agent's final answers the words were found
 * in, newest first.
 */
excerpts: string[]
paneId: string
[k: string]: unknown
}
export interface AgentSearchSession {
excerpts: string[]
provider: string
/**
 * The session's ID in its agent's own records.
 */
sessionId: string
[k: string]: unknown
}
/**
 * `GET /api/app-handoff`: how a browser page of this Server hands a link to the apps of the
 * distribution the Server was built for, and never to another distribution's
 * (`docs/security.md#handing-links-to-the-apps`).
 */
export interface AppHandoff {
/**
 * The origin whose links the Android app opens as verified App Links. Android receives an
 * invitation as `<appLinkOrigin>/invite#<invitation link>`.
 */
appLinkOrigin: string
/**
 * The URL scheme the Desktop and Android apps register: the Desktop receives invitations and
 * both receive Pane links as `<urlScheme>://...`.
 */
urlScheme: string
[k: string]: unknown
}
export interface AuthStatus {
authenticated: boolean
/**
 * The registered device asking.
 */
device?: (AccessDevice | null)
[k: string]: unknown
}
/**
 * The answer to registering or revoking a client installation.
 */
export interface ClientInstallationReceipt {
installationId: string
status: ClientInstallationStatus
[k: string]: unknown
}
/**
 * `POST /api/client-installations`: an installed app's push registration. Only `android`
 * installations with the `fcm` provider register.
 */
export interface ClientInstallationRequest {
installationId: string
platform: string
pushProvider: string
shellVersion: string
token: string
[k: string]: unknown
}
/**
 * `POST /api/closed-items/search`: the words to look for in the conversations of closed items.
 */
export interface ClosedItemSearchRequest {
daemonIds: string[]
query: string
}
/**
 * The closed items whose agent conversations hold a word of the query.
 */
export interface ClosedItemSearchResult {
items: ClosedItemExcerpts[]
[k: string]: unknown
}
export interface ClosedItemExcerpts {
excerpts: string[]
/**
 * The closed item's ID.
 */
id: string
[k: string]: unknown
}
/**
 * A Workspace, Tab or Pane the owner closed and can restore: `GET /api/closed-items`.
 */
export interface ClosedItemSummary {
closedAt: string
daemonId: string
/**
 * The item's AI description when it was closed.
 */
description?: (string | null)
hostName?: (string | null)
id: string
kind: ClosedItemKind
name: string
/**
 * The Pane a Pane item closed, or the only Pane of a closed Tab.
 */
pane?: (ClosedPaneSummary | null)
paneCount: number
/**
 * The Tabs and Panes the item held besides itself, which a search also reads.
 */
parts: ClosedPartSummary[]
/**
 * The working directories, repositories and files of its Panes.
 */
paths: string[]
/**
 * How many Tabs a closed Workspace held; 1 for a Tab or a Pane.
 */
tabCount: number
/**
 * The Tab a closed Pane was in.
 */
tabName?: (string | null)
workspaceName: string
[k: string]: unknown
}
/**
 * What a closed Pane held, as far as a list row shows it.
 */
export interface ClosedPaneSummary {
kind: ClosedPaneKind
/**
 * The agent of an Agent, a Subagent or a new Agent draft.
 */
provider?: (string | null)
[k: string]: unknown
}
/**
 * A Tab or Pane inside a closed item.
 */
export interface ClosedPartSummary {
description?: (string | null)
name: string
[k: string]: unknown
}
export interface StoredClosedItem {
closedAt: string
daemonId: string
id: string
kind: ClosedItemKind
paneCount: number
summary: Sealed
[k: string]: unknown
}
/**
 * A Daemon's maintenance operation as clients see it: the answer to starting one, and each
 * Daemon's latest in `Versions`.
 */
export interface DaemonMaintenance {
action: DaemonMaintenanceAction
detail?: (Sealed | null)
errorCode?: (MaintenanceErrorCode | null)
operationId: string
/**
 * `requested`, `complete`, `versionMismatch`, `reconnecting`, `timedOut`, or the phase the
 * Daemon reported.
 */
phase: string
startedAt: number
state: DaemonMaintenanceState
summary: string
targetVersion?: (string | null)
updatedAt: number
[k: string]: unknown
}
/**
 * `POST /api/daemons/{id}/maintenance`; the Server picks the release an upgrade installs.
 */
export interface DaemonMaintenanceRequest {
action: DaemonMaintenanceAction
}
export interface ErrorResponse {
code: string
message: string
[k: string]: unknown
}
/**
 * The agents a Host can run, in its the Host registry's order.
 */
export interface HostAgentInventory {
agents: HostAgent[]
/**
 * Why the user's login shell PATH could not be read; agents were looked up with the Host's
 * inherited PATH instead.
 */
searchPathError?: (string | null)
titles: HostTitles
[k: string]: unknown
}
/**
 * One agent of a Host's provider registry.
 */
export interface HostAgent {
/**
 * Whether the agent can launch on the Host: the Host's own launch check under the Host's PATH.
 */
available: boolean
/**
 * Present on an explicit version check or update.
 */
cli?: (HostCli | null)
/**
 * A user-defined agent's launch command.
 */
command?: string[]
/**
 * A user-defined ACP agent, the only kind that can be removed.
 */
custom?: boolean
enabled: boolean
/**
 * Why the launch check itself failed.
 */
error?: (string | null)
/**
 * The Host sentence `error` is, which each device renders in its own language: the
 * inventory reaches every device of the Host.
 */
errorText?: (AgentText | null)
/**
 * The Host provider ID, which an Agent Pane names as its provider.
 */
id: string
label: string
[k: string]: unknown
}
/**
 * The executable and release the person saw before choosing to update.
 */
export interface HostCli {
installed?: (string | null)
latest?: (string | null)
outdated: boolean
path: string
updater?: (string | null)
[k: string]: unknown
}
/**
 * A sentence of the Host's catalogs (`crates/text/resources`) beside the words an Agent Pane or
 * the person's conversation also receives in the Host's language: its full key as `kind` (such
 * as `daemonAgents.recovery.reconnecting`) and its slot values. A page renders it in its own
 * language with `agentText()`, which reads the Host's catalogs by full key, and shows the words
 * sent beside it for a key it does not know. A field holding one is named after the words it
 * renders with a `Text` suffix (`blockedReason`, `blockedReasonText`).
 */
export interface AgentText {
kind: string
params?: {
[k: string]: string
}
[k: string]: unknown
}
/**
 * How the Host names Workspaces, Tabs and Panes.
 */
export interface HostTitles {
/**
 * The Host provider ID: `codex` or `claude`.
 */
agent: string
/**
 * The model's reasoning effort ID; `None` uses the model's default.
 */
effort?: (string | null)
enabled: boolean
/**
 * The agent's model ID; `None` uses the agent's default model.
 */
model?: (string | null)
[k: string]: unknown
}
/**
 * The fields of a sealed `hostAgents` Host request.
 */
export interface HostAgentsRequest {
action: HostAgentsAction
}
/**
 * The Host's Titles setting: whether it generates titles and descriptions, and with which of
 * its agents, model and effort. Stoa's own setting, kept in the Daemon's state.
 */
export interface HostTitles1 {
/**
 * The Host provider ID: `codex` or `claude`.
 */
agent: string
/**
 * The model's reasoning effort ID; `None` uses the model's default.
 */
effort?: (string | null)
enabled: boolean
/**
 * The agent's model ID; `None` uses the agent's default model.
 */
model?: (string | null)
[k: string]: unknown
}
/**
 * The fields of a sealed `hostJobs` Host request.
 */
export interface HostJobsRequest {
action: HostJobsAction
}
/**
 * The fields of a sealed `gitQuery` Host request: what the Git Pane asks of its repository.
 */
export interface GitQueryRequest {
paneId: string
path: string
query: GitQuery
[k: string]: unknown
}
/**
 * The fields of a sealed `conversation` Host request: the requesting person's Stoa conversation
 * on that Host.
 */
export interface ConversationRequest {
action: ConversationAction
}
/**
 * The agent a conversation runs on, and the model and effort the person chose for it.
 */
export interface ConversationAgent {
/**
 * The model's reasoning effort ID; `None` runs the model's default.
 */
effort?: (string | null)
/**
 * The agent's model ID; `None` runs the agent's default model.
 */
model?: (string | null)
/**
 * The Host provider ID: `codex` or `claude`.
 */
provider: string
[k: string]: unknown
}
/**
 * What a device shows: its Workspace, Tab and focused Pane on the conversation's Host.
 */
export interface ConversationView {
paneId?: (string | null)
tabId?: (string | null)
workspaceId?: (string | null)
[k: string]: unknown
}
/**
 * The conversation after an action: its latest entries, oldest first.
 */
export interface ConversationState {
/**
 * The current conversation's agent: the one it began on, or for one not begun yet the one it
 * inherited; none for a person's first conversation until its first message.
 */
agent?: (ConversationAgent | null)
/**
 * Only in the reply to `agents`: each agent a conversation can run on this Host as an Agent
 * Pane's provider catalog lists it (`ProviderSnapshotEntry`), in the Host's order.
 */
agents?: (unknown[] | null)
/**
 * The current conversation.
 */
conversationId?: (string | null)
entries: ConversationEntry[]
/**
 * The person's conversations, newest first, only in the reply to `history`.
 */
history?: (ConversationSummary[] | null)
/**
 * Whether the companion is answering.
 */
running: boolean
/**
 * The live voice session, if any.
 */
voice?: (ConversationVoice | null)
[k: string]: unknown
}
/**
 * One entry of the conversation.
 */
export interface ConversationEntry {
/**
 * Unix time in milliseconds.
 */
atMs: number
id: string
/**
 * The Pane an activity concerns.
 */
paneId?: (string | null)
role: ConversationRole
/**
 * Said aloud in a voice session rather than typed or written.
 */
spoken?: boolean
/**
 * The entry's words; for an activity, in the language of the device whose message led to it.
 */
text: string
/**
 * The Host sentence an activity's `text` is, which each of the person's devices renders in
 * its own language.
 */
textText?: (AgentText | null)
[k: string]: unknown
}
/**
 * One of the person's conversations in the history.
 */
export interface ConversationSummary {
id: string
/**
 * Unix time in milliseconds of its latest entry.
 */
lastAtMs: number
/**
 * The beginning of the person's first message.
 */
title: string
[k: string]: unknown
}
/**
 * The person's live voice session in the conversation.
 */
export interface ConversationVoice {
/**
 * The voice service's WebRTC answer, only in the reply to `voiceStart`.
 */
answer?: (string | null)
/**
 * The device-chosen session ID; only the device that started it owns its media.
 */
sessionId: string
[k: string]: unknown
}
/**
 * A `.md` file in `<config>/jobs/` that could not be parsed or validated.
 */
export interface HostInvalidJobFile {
error: string
path: string
[k: string]: unknown
}
/**
 * Summary of one configured Host job for the status board list.
 */
export interface HostJobSummary {
activeRuns?: number
cwd?: (string | null)
enabled: boolean
hasGate?: boolean
id: string
lastRunAt?: (string | null)
lastRunError?: (string | null)
/**
 * `last_run_error` as the Host's sentence, which a page shows in its own language. Absent
 * for anyone else's words (the command's, the operating system's) and for runs kept before
 * it was recorded.
 */
lastRunErrorLocalized?: (LocalizedText | null)
lastRunState?: (string | null)
lastRunSummary?: (string | null)
/**
 * `last_run_summary` as the Host's sentence (why the run was skipped), which a page shows in
 * its own language. Absent for a command's output and for runs kept before it was recorded.
 */
lastRunSummaryLocalized?: (LocalizedText | null)
name: string
nextRunAt?: (string | null)
/**
 * Linked or most recently used Pane for quick navigation when still open.
 */
paneId?: (string | null)
path: string
target: string
totalRuns?: number
triggers?: string[]
workspace?: (string | null)
[k: string]: unknown
}
/**
 * A sentence the Server or a Host says to several people at once, each of whom reads it in their
 * own language: its key in the Server's and Host's catalogs (`crates/text/resources`), its slot
 * values, and the sentence in the sender's language for a reader that does not know the key.
 */
export interface LocalizedText {
key: string
params?: {
[k: string]: string
}
text: string
}
/**
 * Read-only inspection view of one Host job (excluding webhook URLs and secrets).
 */
export interface HostJobDetail {
agent?: (string | null)
body: string
command?: (string | null)
dailyLimit?: (number | null)
effort?: (string | null)
expiresAt?: (string | null)
gate?: (HostJobGateConfig | null)
gateState?: (HostJobGateState | null)
isolation?: (string | null)
job: HostJobSummary
maxRuns?: (number | null)
mode?: (string | null)
model?: (string | null)
overlap: string
recentRuns?: HostJobRun[]
targetKind: string
/**
 * Webhook authentication mode label (`secret/hmac`, `urlOnly`, `verify`), when configured.
 */
webhookAuth?: (string | null)
[k: string]: unknown
}
/**
 * Configured pre-check shell gate on a Host job.
 */
export interface HostJobGateConfig {
command: string
cwd?: (string | null)
timeout?: (string | null)
when: string
[k: string]: unknown
}
/**
 * Last observed shell gate evaluation state.
 */
export interface HostJobGateState {
lastCheckedAt?: (string | null)
lastOutcome?: (string | null)
[k: string]: unknown
}
/**
 * One recorded execution of a Host job.
 */
export interface HostJobRun {
cwd?: (string | null)
error?: (string | null)
/**
 * `error` as the Host's sentence, which a page shows in its own language. Absent for anyone
 * else's words (the command's, the operating system's) and for runs kept before it was
 * recorded.
 */
errorLocalized?: (LocalizedText | null)
exitCode?: (number | null)
finishedAt?: (string | null)
id: string
jobId: string
paneId?: (string | null)
runNumber: number
startedAt: string
state: string
summary?: (string | null)
/**
 * `summary` as the Host's sentence (why the run was skipped), which a page shows in its own
 * language. Absent for a command's output and for runs kept before it was recorded.
 */
summaryLocalized?: (LocalizedText | null)
tabId?: (string | null)
targetKind: string
triggerDetail?: (string | null)
triggerKind: string
workspaceId?: (string | null)
worktreePath?: (string | null)
[k: string]: unknown
}
/**
 * `POST /api/daemons/{id}/preview`: opens a temporary authenticated browser preview origin for a
 * loopback HTTP URL on that Host.
 */
export interface HostPreviewOpenRequest {
embedded?: boolean
/**
 * A top-level document in a native Browser Pane owns a revocable lease.
 */
nativePane?: boolean
url: string
}
/**
 * The preview session `POST /api/daemons/{id}/preview` created. Opening `url` in a browser tab
 * exchanges its one-time fragment grant for an isolated preview cookie and navigates to the Host's
 * loopback path.
 */
export interface HostPreviewSession {
address: string
id: string
origin: string
url: string
[k: string]: unknown
}
export interface PreviewAddress {
address?: (string | null)
supported: boolean
[k: string]: unknown
}
export interface SavePreviewAddress {
address: string
[k: string]: unknown
}
export interface IdentityRename {
expectedRevision: number
id: string
title?: (Sealed | null)
}
/**
 * `POST /api/identities`: the rename was stored.
 */
export interface IdentityRenameReceipt {
ok: boolean
[k: string]: unknown
}
export interface IdentityView {
description?: (string | null)
id: string
manualTitle?: (string | null)
/**
 * An Agent Pane's title in its agent's own records: shown under `manual_title` and over the
 * generated `title` when a person set it, otherwise only in place of a generated title.
 */
nativeTitle?: (string | null)
/**
 * Whether a person set `native_title` (a rename in Stoa or in the agent's CLI) rather than
 * the agent making it up itself. A named title shows over the generated `title`; an unnamed
 * one only stands in while there is no generated title.
 */
nativeTitleNamed?: boolean
revision: number
title?: (string | null)
[k: string]: unknown
}
export interface StoredIdentityView {
daemonId: string
fields: StoredIdentity
id: string
revision: number
[k: string]: unknown
}
export interface StoredIdentity {
aiDescription?: (Sealed | null)
aiTitle?: (Sealed | null)
manualTitle?: (Sealed | null)
nativeTitle?: (Sealed | null)
nativeTitleNamed: boolean
[k: string]: unknown
}
export interface BootstrapSnapshot {
agentStatuses?: AgentPaneStatus[]
daemons: StoredDaemonProjection[]
hostAgents?: DaemonHostAgents[]
hostJobs?: DaemonHostJobsSummary[]
/**
 * Whether preview sessions can be authenticated in a frame under the Stoa origin.
 */
hostPreviewEmbedEnabled?: boolean
/**
 * Whether this Server has a preview base origin configured (`STOA_BROWSER_BASE`).
 */
hostPreviewEnabled?: boolean
sealedRuntime?: SealedRuntimeProjection[]
sequence: GlobalSequence
tabs: Tab[]
terminalCommands?: DaemonTerminalCommands[]
terminalDirectories?: DaemonTerminalDirectories[]
workspaceIndex: WorkspaceIndex
workspaces: Workspace[]
[k: string]: unknown
}
export interface AgentPaneStatus {
/**
 * Work the agent's provider keeps running after the turn and will wake the agent for.
 */
backgroundTasks?: AgentBackgroundTask[]
/**
 * Unix milliseconds when the turn ended, if reported by the Host.
 */
completedAt?: (number | null)
/**
 * The key of the finished, failed or interrupted turn the Pane shows.
 */
completionKey?: (string | null)
completionTurnId?: (string | null)
/**
 * The user is done with the finished turn; a read one that is not still waits on the user.
 */
handled?: boolean
/**
 * Present when this Root Agent Pane runs on an outdated Agent Host generation.
 */
hostUpdate?: (AgentPaneHostUpdate | null)
/**
 * Newest unseen receipt of the requesting person. A look acknowledges only through this ID.
 */
notificationCursor?: (number | null)
/**
 * Which notifications a Root Agent Pane delivers to Desktop and Android devices.
 * `All` delivers every attention event; `Questions` delivers only permission and question
 * requests while keeping completion, new-response and error notifications quiet.
 */
notifications?: ("all" | "questions")
paneId: string
pendingQuestion?: boolean
/**
 * Unix milliseconds when the oldest pending question or approval was requested, if known.
 */
pendingQuestionSince?: (number | null)
read?: boolean
/**
 * Unix milliseconds when the Server observed the start of the current running turn.
 */
runningSince?: (number | null)
state: AgentTurnState
[k: string]: unknown
}
/**
 * Work an agent's provider keeps running after its turn ends and that wakes the agent when it
 * finishes, such as a background shell or subagent.
 */
export interface AgentBackgroundTask {
description: string
id: string
/**
 * The provider's kind of work, such as Claude's `local_bash` or `local_agent`.
 */
kind: string
[k: string]: unknown
}
/**
 * Status of a Root Agent Pane running on an outdated Agent Host generation.
 */
export interface AgentPaneHostUpdate {
canMove: boolean
compatible: boolean
generation: number
resumable: boolean
targetGeneration: number
[k: string]: unknown
}
export interface StoredDaemonProjection {
id: string
lastSeenAt?: (string | null)
profile?: (Sealed | null)
revision: Revision
sleeping?: boolean
status: DaemonConnectionStatus
[k: string]: unknown
}
/**
 * The last agents one Daemon reported.
 */
export interface DaemonHostAgents {
daemonId: string
inventory: HostAgentInventory
[k: string]: unknown
}
/**
 * The last job summary one Daemon reported.
 */
export interface DaemonHostJobsSummary {
daemonId: string
summary: HostJobsSummary
[k: string]: unknown
}
/**
 * Lightweight summary of a Host's configured jobs, pushed over control sockets to keep sidebar
 * indicators current without polling or persisting job definitions on the Server.
 */
export interface HostJobsSummary {
enabled: number
/**
 * Enabled or one-shot jobs whose most recent run failed.
 */
failed: number
/**
 * Markdown files in `<config>/jobs/` that failed to parse or validate.
 */
invalid: number
/**
 * Currently active or waiting job runs on the Host.
 */
running: number
total: number
[k: string]: unknown
}
export interface SealedRuntimeProjection {
daemonId: string
sealed: Sealed
[k: string]: unknown
}
export interface Tab {
/**
 * Whether to use the fork label when the device opens an unnamed item.
 */
forked?: boolean
id: string
layout: LayoutNode
name?: (Sealed | null)
panes: {
[k: string]: Pane
}
revision: Revision
workspaceId: string
[k: string]: unknown
}
export interface Pane {
content: StoredPaneContent
id: string
[k: string]: unknown
}
export interface StoredPaneContent {
sealed?: (Sealed | null)
sessionTag?: (SealedTag | null)
structure: PaneStructure
subagentTag?: (SealedTag | null)
[k: string]: unknown
}
/**
 * Every Terminal command one Daemon currently reports; an empty list means none are running.
 */
export interface DaemonTerminalCommands {
commands: TerminalCommand[]
daemonId: string
[k: string]: unknown
}
/**
 * The executable a Terminal Pane runs in its foreground instead of its shell. Only the name is
 * shared, never arguments or environment.
 */
export interface TerminalCommand {
command: string
paneId: string
[k: string]: unknown
}
/**
 * Every Terminal working directory one Daemon currently reports.
 */
export interface DaemonTerminalDirectories {
daemonId: string
directories: TerminalDirectory[]
[k: string]: unknown
}
/**
 * The working directory of a Terminal Pane's shell, with the Host user's home directory written
 * as `~`, the way shell prompts show it.
 */
export interface TerminalDirectory {
directory: string
paneId: string
[k: string]: unknown
}
export interface WorkspaceIndex {
revision: Revision
workspaceIds: string[]
[k: string]: unknown
}
export interface Workspace {
daemonId: string
/**
 * Whether to use the fork label when the device opens an unnamed item.
 */
forked?: boolean
id: string
name?: (Sealed | null)
revision: Revision
tabIds: string[]
[k: string]: unknown
}
/**
 * The device that approved a new Host from its link, and the pairing it started.
 */
export interface InstallPairing {
deviceId: string
deviceName: string
inviteId: string
[k: string]: unknown
}
export interface InstallSessionSummary {
architecture: string
daemonVersion: string
/**
 * The Host a relink returns to, or null for a new Host waiting for approval.
 */
existingDaemonId?: (string | null)
expiresAt: string
hostname: string
platform: string
userCode: string
[k: string]: unknown
}
/**
 * `POST /api/install-sessions/{code}/approve` for a new Host whose install sent a verifier.
 */
export interface InstallApprovalRequest {
/**
 * The pairing the approving device starts; the same one again returns the same result.
 */
inviteId: string
redeemProof: string
[k: string]: unknown
}
/**
 * `POST /api/access/invites/preview`: what an invitation does, before the device uses it. It
 * carries the invitation's verifier, `SHA-256(redeemProof)`, which only the link (or the Server's
 * own record) gives and which can never redeem the invitation, so a captured preview is no use.
 */
export interface AccessInvitePreviewRequest {
code: string
verifier: string
[k: string]: unknown
}
export interface AccessInvitePreview {
/**
 * `device` adds the device to the inviting person's devices; `daemon` shares a Host.
 */
kind: ("daemon" | "device")
/**
 * The inviting person's name: for a `device` invitation, the person the device joins; for a
 * `daemon` invitation a device made, who shares the Host. A Host's own invitation has none.
 */
personName?: (string | null)
[k: string]: unknown
}
export interface InstallApproval {
/**
 * The pairing to confirm with the new Host, when it was approved from its link.
 */
pairing?: (RedeemedPairing | null)
[k: string]: unknown
}
/**
 * `POST /api/access/device-messages`: a message to another remembered device of the same person.
 */
export interface DeviceMessageRequest {
body: string
/**
 * The Host a ring carries.
 */
daemonId?: (string | null)
/**
 * Made by the sender; sending the same message again is accepted once more.
 */
id: string
kind: DeviceMessageKind
to: string
[k: string]: unknown
}
/**
 * `GET /api/access/device-messages`.
 */
export interface DeviceMessageList {
messages: DeviceMessage[]
[k: string]: unknown
}
/**
 * A message waiting for this device, with the sender the Server attaches.
 */
export interface DeviceMessage {
body: string
daemonId?: (string | null)
from: string
id: string
kind: DeviceMessageKind
[k: string]: unknown
}
export interface AggregateRevision {
aggregate: AggregateRef
revision: Revision
[k: string]: unknown
}
export interface RevisionConflict {
actual: Revision
aggregate: AggregateRef
expected: Revision
[k: string]: unknown
}
export interface PaneShareCreateRequest {
intentId: string
issueProof: string
lifetime: PaneShareLifetime
mode: PaneShareMode
[k: string]: unknown
}
/**
 * A new share link and the only time its URL is told.
 */
export interface PaneShareCreated {
share: PaneShare
url: string
[k: string]: unknown
}
/**
 * A share link that still opens. The link itself is shown only when it is made.
 */
export interface PaneShare {
createdAt: string
expiresAt: string
/**
 * The share a guest forked this Pane from.
 */
forkedFrom?: (string | null)
guests: PaneShareGuest[]
/**
 * The link's last characters, to tell links apart.
 */
hint: string
id: string
mode: PaneShareMode
paneId: string
[k: string]: unknown
}
/**
 * Someone who opened a share link.
 */
export interface PaneShareGuest {
lastSeenAt: string
/**
 * The name a guest of a `write` link gave; `read` guests give none.
 */
name?: (string | null)
openedAt: string
[k: string]: unknown
}
export interface PaneShareList {
shares: PaneShare[]
[k: string]: unknown
}
/**
 * `GET /api/releases`, public: the newest downloadable file of each product and platform. A
 * Server without release files of its own lists those of its `STOA_RELEASES_URL` Server.
 */
export interface Releases {
/**
 * When the files were last compared with the published releases (Unix seconds); `None`
 * when the Server knows of no files.
 */
checkedAt?: (number | null)
downloads: ReleaseDownload[]
[k: string]: unknown
}
/**
 * One downloadable release file.
 */
export interface ReleaseDownload {
/**
 * For a Daemon: the release's signed manifest of this platform, which names the file's
 * version, commit, size and SHA-256. An installed Daemon upgrades only to a file whose
 * manifest its own release key signed.
 */
manifest?: (SignedManifest | null)
/**
 * File name, also the name a saved download gets.
 */
name: string
platform: ReleasePlatform
product: ReleaseProduct
/**
 * Lowercase hexadecimal SHA-256 of the file.
 */
sha256: string
size: number
/**
 * The signed package an installed Desktop app of this platform updates itself with, from
 * the same release; absent when that release carries none.
 */
update?: (ReleaseUpdate | null)
/**
 * Absolute URL that serves the newest file of this product and platform.
 */
url: string
version: string
[k: string]: unknown
}
/**
 * A Daemon release manifest and its signature, as the release publishes them.
 */
export interface SignedManifest {
/**
 * The base64 Ed25519 signature: the release's `.sig` file.
 */
signature: string
/**
 * The manifest exactly as signed.
 */
text: string
[k: string]: unknown
}
/**
 * A Desktop update package: the macOS `.app.tar.gz` or the Windows installer, as the Tauri
 * updater downloads it.
 */
export interface ReleaseUpdate {
/**
 * The updater signature: the base64 `.sig` file the release carries beside the package.
 */
signature: string
/**
 * Absolute URL that serves the package.
 */
url: string
[k: string]: unknown
}
/**
 * The share link of a Pane the guest forked, opened in this browser.
 */
export interface ShareForkOpened {
keyShareId: string
shareId: string
[k: string]: unknown
}
/**
 * Opens a share link in this browser. A `write` link needs the guest's name.
 */
export interface ShareOpenRequest {
guestName?: (string | null)
token: string
[k: string]: unknown
}
/**
 * What a guest's page shows of the shared Pane.
 */
export interface ShareView {
expiresAt: string
guestName?: (string | null)
/**
 * The Pane's Host is connected; the conversation lives only there.
 */
hostOnline: boolean
id: string
keyShareId: string
mode: PaneShareMode
paneId: string
[k: string]: unknown
}
/**
 * The direct routes a Terminal attachment may try besides the `/ws/terminals` relay.
 */
export interface TerminalRouteDescriptor {
loopback?: (TerminalLoopbackRoute | null)
[k: string]: unknown
}
export interface TerminalLoopbackRoute {
expiresAt: number
ticket: string
url: string
[k: string]: unknown
}
export interface TerminalRouteRequest {
attachmentId: string
}
/**
 * `GET /api/versions`: the running builds, the newest releases and every Host's Daemon.
 */
export interface Versions {
daemons: {
[k: string]: DaemonVersion
}
/**
 * Newest published Android app release. Clients compare apps with `Releases` instead.
 */
latestAndroid?: (ReleaseVersion | null)
latestDaemon?: (ReleaseVersion | null)
server: BuildVersion
web?: (BuildVersion | null)
[k: string]: unknown
}
export interface DaemonVersion {
activity: DaemonActivity
/**
 * Host processes as the connected Daemon reported them; empty while it is not connected.
 */
hosts: DaemonHostVersion[]
maintenance?: (DaemonMaintenance | null)
update: DaemonUpdateState
/**
 * The connected Daemon's version; null while it is not connected.
 */
version?: (string | null)
[k: string]: unknown
}
/**
 * The Host's running Root Agents and its Terminal Panes, which a maintenance confirmation names.
 */
export interface DaemonActivity {
activeAgents: number
terminals: number
[k: string]: unknown
}
export interface DaemonHostVersion {
/**
 * For the Agent Host, the oldest generation this Daemon keeps using until it replaces the
 * Host. The Panes of an older Host stay disconnected until then.
 */
compatibleGeneration?: (number | null)
/**
 * The running Host's generation; absent while the Daemon cannot reach it.
 */
generation?: (number | null)
kind: DaemonHostKind
/**
 * Generation this Daemon ships; a newer value than `generation` is an available update.
 */
targetGeneration: number
update: DaemonHostUpdate
/**
 * Build version of the running Host process, when it reports one.
 */
version?: (string | null)
/**
 * What an `Automatic` update waits for before the older Agent Host it keeps beside the
 * current one ends.
 */
waiting?: (DaemonHostWait | null)
[k: string]: unknown
}
/**
 * Why an outdated Host is still running. Until it ends, its Panes keep running on it, or stay
 * unavailable when it is older than `compatible_generation`.
 */
export interface DaemonHostWait {
/**
 * How many Panes the older Agent Host still runs, for `OpenPanes`, `HostLimit` and
 * `IncompatiblePanes`.
 */
paneCount?: (number | null)
/**
 * The Pane whose work holds the update, when one does.
 */
paneId?: (string | null)
reason: DaemonHostWaitReason
/**
 * Unix seconds since when the update has waited for this reason.
 */
since: number
[k: string]: unknown
}
/**
 * The newest published release and when it was collected (Unix seconds).
 */
export interface ReleaseVersion {
checkedAt: number
version?: (string | null)
[k: string]: unknown
}
/**
 * The version and commit of a running build.
 */
export interface BuildVersion {
commit?: (string | null)
/**
 * For the Web: a hash of what the build serves. Two releases with the same fingerprint
 * serve the same Web, whatever their version and commit.
 */
fingerprint?: (string | null)
version: string
[k: string]: unknown
}
