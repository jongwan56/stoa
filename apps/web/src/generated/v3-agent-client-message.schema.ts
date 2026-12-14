// Generated from Rust protocol schema. Do not edit.


export type AgentClientMessage = ({
afterSequence?: (number | null)
attachmentId: string
paneId: string
/**
 * The complete provider snapshot this client can still reconstruct from.
 */
snapshotBase?: (string | null)
streamEpoch?: (string | null)
type: "attach"
[k: string]: unknown
} | {
attachment: AgentAttachment
attachmentId: string
operationId: string
paneId: string
sequence: number
type: "uploadStart"
uploadAttemptId: string
[k: string]: unknown
} | {
attachmentId: string
data: string
fileId: string
offset: number
operationId: string
paneId: string
sequence: number
type: "uploadChunk"
uploadAttemptId: string
[k: string]: unknown
} | {
attachmentId: string
fileId: string
operationId: string
paneId: string
sequence: number
type: "uploadComplete"
uploadAttemptId: string
[k: string]: unknown
} | {
attachmentId: string
operationId: string
paneId: string
sequence: number
subagentId: string
type: "openSubagent"
[k: string]: unknown
} | {
attachmentId: string
boundary: unknown
operationId: string
paneId: string
placement: AgentForkPlacement
sequence: number
type: "forkAgent"
[k: string]: unknown
} | {
action: AgentProviderAction
attachmentId: string
operationId: string
paneId: string
sequence: number
type: "providerAction"
[k: string]: unknown
} | {
attachmentId: string
paneId: string
type: "detach"
[k: string]: unknown
})
/**
 * Where a forked Root Agent opens: beside its source, or in a new `Fork` Workspace.
 */
export type AgentForkPlacement = ("beside" | "workspace")
export type AgentProviderAction = {
args: unknown
method: string
type: "provider"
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
