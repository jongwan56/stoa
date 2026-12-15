// Generated from Rust protocol schema. Do not edit.


export type AgentDaemonMessage = ({
envelope: unknown
paneId: string
runtimeSequence: number
streamEpoch: string
type: "provider"
[k: string]: unknown
} | {
attachmentId: string
operationId: string
paneId: string
result: AgentProviderActionResult
type: "providerActionResult"
[k: string]: unknown
} | {
attachmentId: string
chunkCount: number
chunkIndex: number
paneId: string
snapshot: AgentRuntimeSnapshot
transferId: string
type: "snapshot"
[k: string]: unknown
} | {
item: AgentTimelineItem
paneId: string
runtimeSequence: number
streamEpoch: string
type: "itemUpsert"
[k: string]: unknown
} | {
completedAt?: (number | null)
paneId: string
runningSince?: (number | null)
runtimeSequence: number
state: AgentTurnState
streamEpoch: string
turnId?: (string | null)
type: "turnState"
[k: string]: unknown
} | {
/**
 * The provider's background work as a whole set; only this message changes it.
 */
backgroundTasks?: AgentBackgroundTask[]
completedAt?: (number | null)
/**
 * Present when this Root Agent Pane runs on an outdated Agent Host generation.
 */
hostUpdate?: (AgentPaneHostUpdate | null)
paneId: string
pendingQuestion?: (AgentPendingQuestion | null)
runningSince?: (number | null)
runtimeSequence: number
state: AgentTurnState
streamEpoch: string
turnId?: (string | null)
type: "statusSnapshot"
[k: string]: unknown
} | {
paneId: string
requestId: string
runtimeSequence: number
streamEpoch: string
type: "attentionResolved"
[k: string]: unknown
} | {
paneId: string
/**
 * the Host's preview of the answer or request; absent when the Host had only fallback text.
 */
preview?: (string | null)
reason: AgentAttentionReason
/**
 * The permission request a `permission` attention asks about.
 */
requestId?: (string | null)
runtimeSequence: number
streamEpoch: string
/**
 * When the Host raised it; one attention keeps one timestamp across replays.
 */
timestamp: string
turnId?: (string | null)
type: "attention"
[k: string]: unknown
} | {
paneId: string
runtimeSequence: number
streamEpoch: string
type: "attentionCleared"
[k: string]: unknown
} | {
attachment: AgentAttachment
attachmentId: string
operationId: string
paneId: string
type: "attachmentReady"
[k: string]: unknown
} | {
messages: AgentMessageImages[]
paneId: string
runtimeSequence: number
streamEpoch: string
type: "messageImages"
[k: string]: unknown
} | {
metadata: AgentRuntimeMetadata1
paneId: string
runtimeSequence: number
streamEpoch: string
type: "runtimeMetadataUpdated"
[k: string]: unknown
} | {
attachmentId: string
operationId: string
paneId: string
projectionPaneId: string
type: "projectionCreated"
[k: string]: unknown
} | {
attachmentId: string
forkPaneId: string
operationId: string
paneId: string
type: "forkCreated"
[k: string]: unknown
} | {
accepted: boolean
attachmentId: string
code: string
operationId: string
paneId: string
/**
 * Present when a page can act on the kind of refusal.
 */
refusal?: (AgentCommandRefusal | null)
type: "commandReceipt"
/**
 * Contiguous bytes already stored when resuming an uploadStart.
 */
uploadOffset?: (number | null)
[k: string]: unknown
} | {
attachmentId?: (string | null)
code: string
message: string
/**
 * The Host sentence `message` is, which each reader renders in their own language. An
 * error without an attachment reaches every device showing the Pane.
 */
messageText?: (AgentText | null)
paneId: string
type: "error"
[k: string]: unknown
} | {
named?: (boolean | null)
paneId: string
title?: (string | null)
type: "nativeTitle"
[k: string]: unknown
} | {
name: string
paneId: string
title: string
type: "sessionNamed"
[k: string]: unknown
})
/**
 * Data returned by provider actions that answer instead of only acknowledging.
 */
export type AgentProviderActionResult = {
type: "provider"
value: unknown
[k: string]: unknown
}
export type AgentContentKind = ("image" | "audio" | "resource")
export type AgentContextKind = ("skill" | "file")
export type AgentMessageDelivery = "async"
export type AgentItemKind = ("userMessage" | "progress" | "reasoningSummary" | "plan" | "command" | "tool" | "webSearch" | "imageView" | "fileChange" | "finalAnswer" | "approval" | "question" | "turnStatus" | "unknown")
export type AgentItemStatus = ("pending" | "inProgress" | "completed" | "failed" | "declined" | "interrupted")
export type AgentTurnState = ("idle" | "running" | "completed" | "failed" | "interrupted" | "recovering" | "unavailable")
/**
 * Why the Host says an agent needs the user: its turn ended, it asks permission (including a
 * question), or it entered an error state.
 */
export type AgentAttentionReason = ("finished" | "response" | "permission" | "error")
/**
 * What kind of refusal a `CommandReceipt` reports, for a page that acts on it; the receipt's
 * `code` still says it in words.
 */
export type AgentCommandRefusal = "unsupportedRequest"

export interface AgentRuntimeSnapshot {
historyComplete: boolean
/**
 * Notification summaries of the conversation; the Host state travels in `provider_state`.
 */
items: AgentTimelineItem[]
/**
 * Every message of the Pane that the user sent images with.
 */
messageImages?: AgentMessageImages[]
metadata?: AgentRuntimeMetadata
providerState?: unknown
runtimeSequence: number
state: AgentTurnState
streamEpoch: string
turnId?: (string | null)
[k: string]: unknown
}
export interface AgentTimelineItem {
attachments?: AgentAttachment[]
/**
 * Unix milliseconds when the Daemon denies this pending approval on the user's behalf.
 */
autoDenyAtMs?: (number | null)
content?: AgentContentItem[]
context?: AgentContextReference[]
cwd?: (string | null)
decisions?: string[]
/**
 * Async questions keep the turn running and are answered through steering.
 */
delivery?: (AgentMessageDelivery | null)
detail?: (string | null)
durationMs?: (number | null)
exitCode?: (number | null)
files?: AgentFileChange[]
id: string
kind: AgentItemKind
questions?: AgentQuestion[]
/**
 * Unix milliseconds when a question or approval was requested, if known.
 */
requestedAt?: (number | null)
resolution?: (string | null)
/**
 * Provider-reported turn start, converted from Unix seconds to milliseconds.
 * Only populated on turnStatus items; never inferred from a local clock.
 */
startedAtMs?: (number | null)
status: AgentItemStatus
steps?: AgentPlanStep[]
text?: (string | null)
title?: (string | null)
truncated?: boolean
turnId: string
[k: string]: unknown
}
export interface AgentAttachment {
id: string
mime: string
name: string
sha256: string
size: number
[k: string]: unknown
}
export interface AgentContentItem {
/**
 * Bounded provider-returned base64. It is rendered as media and never exposed as raw detail.
 */
data?: (string | null)
kind: AgentContentKind
mime?: (string | null)
name?: (string | null)
/**
 * A Host path or an HTTP(S) resource. Local paths are read through the Host capability.
 */
uri?: (string | null)
[k: string]: unknown
}
export interface AgentContextReference {
kind: AgentContextKind
name: string
path: string
[k: string]: unknown
}
export interface AgentFileChange {
kind: string
path: string
[k: string]: unknown
}
export interface AgentQuestion {
allowOther?: boolean
header: string
id: string
multiple?: boolean
options?: AgentQuestionOption[]
question: string
required?: boolean
secret?: boolean
[k: string]: unknown
}
export interface AgentQuestionOption {
description: string
label: string
[k: string]: unknown
}
export interface AgentPlanStep {
status: AgentItemStatus
text: string
[k: string]: unknown
}
/**
 * The images a user sent with one Agent message, kept on the Host as the Pane's attachments.
 * `client_message_id` is the ID the Composer gave the message; `provider_message_id` is the
 * agent's own ID for it once the agent reports it, which is how its history names the message.
 */
export interface AgentMessageImages {
clientMessageId: string
images: AgentAttachment[]
providerMessageId?: (string | null)
[k: string]: unknown
}
/**
 * What a client needs about an Agent Pane besides its the Host state, which the Host owns.
 */
export interface AgentRuntimeMetadata {
/**
 * Why the Pane cannot take input right now, shown above its conversation, in the Host's
 * language.
 */
blockedReason?: (string | null)
/**
 * The Host sentence `blocked_reason` is, which each reader renders in their own language;
 * absent for words no catalog holds, such as an agent's own error.
 */
blockedReasonText?: (AgentText | null)
cwd?: (string | null)
/**
 * The Host provider ID, such as `claude`, `codex` or an ACP agent's ID.
 */
provider?: string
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
 * A running turn is awaiting a question answer or tool approval.
 */
export interface AgentPendingQuestion {
/**
 * Oldest known request time, in Unix milliseconds.
 */
since?: (number | null)
}
/**
 * What a client needs about an Agent Pane besides its the Host state, which the Host owns.
 */
export interface AgentRuntimeMetadata1 {
/**
 * Why the Pane cannot take input right now, shown above its conversation, in the Host's
 * language.
 */
blockedReason?: (string | null)
/**
 * The Host sentence `blocked_reason` is, which each reader renders in their own language;
 * absent for words no catalog holds, such as an agent's own error.
 */
blockedReasonText?: (AgentText | null)
cwd?: (string | null)
/**
 * The Host provider ID, such as `claude`, `codex` or an ACP agent's ID.
 */
provider?: string
[k: string]: unknown
}
