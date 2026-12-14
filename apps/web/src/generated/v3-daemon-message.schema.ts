// Generated from Rust protocol schema. Do not edit.


export type DaemonMessage = ({
type: "keysMissing"
[k: string]: unknown
} | PairAccept | {
deviceId: string
inviteId: string
type: "pairRejected"
[k: string]: unknown
} | {
bundleId?: (string | null)
deviceId?: (string | null)
sealed: Sealed
type: "sealedRuntime"
[k: string]: unknown
} | {
requestId: string
sealed: Sealed
type: "sealedHostRpcResult"
} | {
keyShareId: string
type: "shareKeyEndedAck"
[k: string]: unknown
} | {
deliveryId: string
type: "hostDeliveryHandled"
[k: string]: unknown
} | {
sleeping: boolean
type: "powerState"
[k: string]: unknown
} | {
hosts: DaemonHostVersion[]
type: "hostVersions"
[k: string]: unknown
} | {
accepted: boolean
requestId: string
type: "agentRouteAuthorized"
[k: string]: unknown
} | {
/**
 * The Daemon's loopback listeners as `<name>:<port>`. The Server ignores other names.
 */
capabilities: string[]
daemonId: string
/**
 * Hosts observed when the connection opened.
 */
hosts: DaemonHostVersion[]
platform: string
type: "hello"
version: string
versions: VersionRange
[k: string]: unknown
} | {
sentAt: string
type: "heartbeat"
[k: string]: unknown
} | {
protocolMajor: number
/**
 * Control is usable while individual Agent sessions finish recovering.
 */
recoveryPending: number
type: "ready"
[k: string]: unknown
} | {
action: DaemonMaintenanceAction
errorCode?: (MaintenanceErrorCode | null)
operationId: string
phase: MaintenancePhase
reportId?: (string | null)
sealedDetail?: (Sealed | null)
state: DaemonMaintenanceState
type: "maintenanceProgress"
[k: string]: unknown
} | {
generationId: string
paneId: string
requestId: string
type: "terminalReady"
[k: string]: unknown
} | {
code: TerminalControlError
detail?: (Sealed | null)
paneId: string
requestId?: (string | null)
type: "terminalError"
[k: string]: unknown
} | {
failure?: (HostControlFailure | null)
ok: boolean
requestId: string
type: "forceMoveAgentPaneResult"
[k: string]: unknown
} | {
body?: {
[k: string]: unknown
}
requestId: string
status: number
type: "jobHookResult"
[k: string]: unknown
} | {
summary: HostJobsSummary
type: "hostJobsSummary"
[k: string]: unknown
} | {
requestId: string
response?: (PreviewStateResponse | null)
type: "previewStateResult"
[k: string]: unknown
} | {
bundleId: string
paneId: string
type: "conversationPaneRequest"
[k: string]: unknown
})
/**
 * An opaque, versioned value. Only endpoints have the key to authenticate its contents.
 */
export type Sealed = string
/**
 * A long-lived process the Daemon supervises. Replacing one ends the work it keeps alive.
 */
export type DaemonHostKind = ("other" | "agent" | "provider" | "terminal")
export type DaemonHostUpdate = ("current" | "automatic" | "deferred" | "unknown")
export type DaemonHostWaitReason = ("preparing" | "turn" | "background" | "request" | "notResumable" | "rewind" | "openPanes" | "incompatiblePanes" | "hostLimit" | "unknown")
export type DaemonMaintenanceAction = ("upgrade" | "restartDaemon" | "restartAllHosts" | "restartAgentHosts" | "restartTerminalHost")
export type MaintenanceErrorCode = ("maintenance_busy" | "maintenance_failed")
export type MaintenancePhase = ("busy" | "building" | "restarting" | "applying" | "complete" | "failed" | "unknown")
export type DaemonMaintenanceState = ("running" | "succeeded" | "failed")
export type TerminalControlError = ("pty_spawn_failed" | "pty_close_failed" | "webrtc_failed" | "unknown")
export type HostControlErrorCode = ("pane_directory_unavailable" | "git_repository_missing" | "force_move_failed")
export type PreviewStateResponse = ({
cookies: PreviewCookie[]
type: "cookies"
[k: string]: unknown
} | {
type: "saved"
[k: string]: unknown
})
export type PreviewSameSite = ("lax" | "strict" | "none")

export interface PairAccept {
type: "pairAccept"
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
export interface VersionRange {
maximum: number
minimum: number
[k: string]: unknown
}
export interface HostControlFailure {
code: HostControlErrorCode
detail?: (Sealed | null)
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
/**
 * A proxied HTTP-only cookie. Debug output must never include its value.
 */
export interface PreviewCookie {
/**
 * Unix seconds. An already expired entry removes the corresponding cookie.
 */
expiresAt: number
name: string
path: string
port: number
sameSite: PreviewSameSite
secure: boolean
value: string
[k: string]: unknown
}
