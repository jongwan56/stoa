// Generated from Rust protocol schema. Do not edit.


export type ServerMessage = ({
oldestReplaySequence: GlobalSequence
protocolMajor: number
sequence: GlobalSequence
type: "welcome"
[k: string]: unknown
} | {
batch: ChangeBatch
type: "changeBatch"
[k: string]: unknown
} | {
sequence: GlobalSequence
type: "snapshotRequired"
[k: string]: unknown
} | {
daemonId: string
lastSeenAt?: (string | null)
sleeping?: boolean
status: DaemonConnectionStatus
type: "daemonStatus"
[k: string]: unknown
} | {
statuses: AgentPaneStatus[]
type: "agentStatuses"
[k: string]: unknown
} | {
status: AgentPaneStatus
type: "agentStatus"
[k: string]: unknown
} | {
bundleId?: (string | null)
daemonId: string
deviceId?: (string | null)
sealed: Sealed
type: "sealedRuntime"
[k: string]: unknown
} | {
daemonId: string
summary: HostJobsSummary
type: "hostJobsSummary"
[k: string]: unknown
} | {
type: "identitiesChanged"
[k: string]: unknown
} | {
daemonId: string
type: "hostKeysChanged"
[k: string]: unknown
} | {
daemonId?: (string | null)
type: "pendingInstallsChanged"
[k: string]: unknown
} | {
daemonId?: (string | null)
type: "versionsChanged"
[k: string]: unknown
} | {
nonce: string
type: "pong"
[k: string]: unknown
} | {
code: string
message: string
type: "error"
[k: string]: unknown
})
export type GlobalSequence = number
export type AggregateChange = ({
aggregate: AggregateRef
operation: "replace"
revision: Revision
value: AggregateValue
[k: string]: unknown
} | {
aggregate: AggregateRef
operation: "delete"
revision: Revision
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
export type Revision = number
export type AggregateValue = ({
type: "workspaceIndex"
value: WorkspaceIndex
[k: string]: unknown
} | {
type: "daemon"
value: DaemonProjection
[k: string]: unknown
} | {
type: "workspace"
value: Workspace
[k: string]: unknown
} | {
type: "tab"
value: Tab
[k: string]: unknown
})
export type Name = string
export type DaemonConnectionStatus = ("online" | "reconnecting" | "offline")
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
export type PaneContent = ({
cwd: string
provider: string
sourcePaneId: string
target: unknown
type: "work"
[k: string]: unknown
} | {
hostPreview?: boolean
type: "browser"
url: string
[k: string]: unknown
} | {
path: string
type: "git"
[k: string]: unknown
} | {
type: "terminal"
[k: string]: unknown
} | {
/**
 * Present when opened by a Host job, another Agent Pane or Stoa's Assistant.
 */
origin?: (PaneOrigin | null)
provider: string
/**
 * Starts with [`PENDING_PROVIDER_SESSION_PREFIX`] until the provider allocates its own.
 */
providerSessionId?: (string | null)
type: "rootAgent"
[k: string]: unknown
} | {
parentPaneId: string
provider: string
providerSubagentId: string
type: "subagentProjection"
[k: string]: unknown
})
/**
 * How a Root Agent Pane was opened when it was not started directly by the user.
 */
export type PaneOrigin = ({
jobId: string
jobName?: (string | null)
type: "job"
[k: string]: unknown
} | {
paneId: string
type: "agent"
[k: string]: unknown
} | {
type: "assistant"
[k: string]: unknown
})
export type AgentTurnState = ("idle" | "running" | "completed" | "failed" | "interrupted" | "recovering" | "unavailable")
/**
 * An opaque, versioned value. Only endpoints have the key to authenticate its contents.
 */
export type Sealed = string

export interface ChangeBatch {
changes: AggregateChange[]
mutationId?: (string | null)
sequence: GlobalSequence
[k: string]: unknown
}
export interface WorkspaceIndex {
revision: Revision
workspaceIds: string[]
[k: string]: unknown
}
export interface DaemonProjection {
id: string
lastSeenAt?: (string | null)
name: Name
revision: Revision
sleeping?: boolean
status: DaemonConnectionStatus
[k: string]: unknown
}
export interface Workspace {
daemonId: string
/**
 * Whether to use the fork label when the device opens an unnamed item.
 */
forked?: boolean
id: string
name: Name
revision: Revision
tabIds: string[]
[k: string]: unknown
}
export interface Tab {
/**
 * Whether to use the fork label when the device opens an unnamed item.
 */
forked?: boolean
id: string
layout: LayoutNode
name: Name
panes: {
[k: string]: Pane
}
revision: Revision
workspaceId: string
[k: string]: unknown
}
export interface Pane {
content: PaneContent
id: string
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
 * Which notifications this Root Agent Pane delivers to Desktop and Android devices.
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
 * Unix milliseconds when the current running turn started, if known.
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
