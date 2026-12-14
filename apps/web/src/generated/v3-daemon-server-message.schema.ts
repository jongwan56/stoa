// Generated from Rust protocol schema. Do not edit.


export type DaemonServerMessage = (KeyRecipients | PendingPairHello | {
attachmentId: string
/**
 * @minItems 16
 * @maxItems 16
 */
clientSalt: [number, number, number, number, number, number, number, number, number, number, number, number, number, number, number, number]
paneId: string
type: "terminalAttachmentEnded"
[k: string]: unknown
} | {
bundleId: string
deviceId: string
/**
 * The asking device's language tag (`en`, `ko`).
 */
language: string
preview?: (PreviewAddressPolicy | null)
request: HostRpcRequest
type: "sealedHostRpc"
[k: string]: unknown
} | {
reportId: string
type: "maintenanceProgressReceived"
[k: string]: unknown
} | {
type: "startKeyReset"
[k: string]: unknown
} | {
resetId: string
type: "keyResetCompleted"
[k: string]: unknown
} | {
keyShareId: string
type: "shareKeyEnded"
[k: string]: unknown
} | HostDelivery | {
expiresAt: number
origin: string
requestId: string
ticketHash: string
type: "authorizeAgentRoute"
[k: string]: unknown
} | {
/**
 * The Server features the Daemon may use.
 */
capabilities: string[]
heartbeatIntervalMs: number
protocolMajor: number
type: "welcome"
[k: string]: unknown
} | {
action: DaemonMaintenanceAction
operationId: string
targetVersion?: (string | null)
type: "startMaintenance"
[k: string]: unknown
} | {
paneId: string
requestId: string
type: "forceMoveAgentPane"
[k: string]: unknown
} | {
cols: number
paneId: string
recoveryCwd?: (Sealed | null)
requestId: string
rows: number
sourcePaneId?: (string | null)
type: "ensureStoredTerminal"
[k: string]: unknown
} | {
paneId: string
requestId: string
type: "closeTerminal"
[k: string]: unknown
} | {
paneId: string
requestId: string
type: "closeAgent"
[k: string]: unknown
} | {
agents: StoredAgentPaneInventory[]
inventorySequence: GlobalSequence
terminalContexts: {
[k: string]: Sealed
}
terminals: string[]
type: "reconcileStoredState"
[k: string]: unknown
} | {
attachmentId: string
expiresAt: number
paneId: string
ticketHash: string
type: "authorizeTerminalRoute"
[k: string]: unknown
} | {
range?: (ByteRange | null)
requestId: string
sessionId: string
type: "openFileDownload"
[k: string]: unknown
} | {
bodyBase64?: string
headers?: {
[k: string]: string
}
hookId: string
method: string
requestId: string
type: "jobHook"
url: string
[k: string]: unknown
} | {
action: PreviewStateAction
bundleId: string
requestId: string
type: "previewState"
[k: string]: unknown
})
export type HostRpcKind = ("gitQuery" | "hostAgents" | "hostJobs" | "searchAgents" | "searchClosedItems" | "conversation" | "previewAddress" | "openTerminalWebRtc" | "preparePane" | "captureClosedContexts" | "agentServers")
/**
 * An opaque, versioned value. Only endpoints have the key to authenticate its contents.
 */
export type Sealed = string
export type DaemonMaintenanceAction = ("upgrade" | "restartDaemon" | "restartAllHosts" | "restartAgentHosts" | "restartTerminalHost")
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
export type GlobalSequence = number
export type PreviewStateAction = ({
paneId: string
type: "getAddress"
[k: string]: unknown
} | {
address: string
paneId: string
type: "setAddress"
[k: string]: unknown
} | {
paneId: string
type: "forgetPane"
[k: string]: unknown
} | {
type: "getCookies"
[k: string]: unknown
} | {
cookies: PreviewCookie[]
type: "updateCookies"
[k: string]: unknown
})
export type PreviewSameSite = ("lax" | "strict" | "none")

export interface KeyRecipients {
type: "keyRecipients"
[k: string]: unknown
}
export interface PendingPairHello {
type: "pairHello"
[k: string]: unknown
}
/**
 * Authorization facts for a sealed preview address. The address itself is never visible here.
 */
export interface PreviewAddressPolicy {
files: boolean
gatewayHost?: (string | null)
}
export interface HostRpcRequest {
kind: HostRpcKind
paneId?: (string | null)
requestId: string
sealed: Sealed
}
export interface HostDelivery {
type: "hostDelivery"
[k: string]: unknown
}
export interface StoredAgentPaneInventory {
content: StoredPaneContent
paneId: string
recoveryCwd?: (Sealed | null)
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
 * One HTTP byte range as requested: `bytes=start-end`, `bytes=start-` or the suffix `bytes=-end`.
 */
export interface ByteRange {
end?: (number | null)
/**
 * Absent for a suffix range, whose `end` is then the number of final bytes.
 */
start?: (number | null)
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
