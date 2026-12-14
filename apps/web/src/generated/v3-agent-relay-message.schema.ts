// Generated from Rust protocol schema. Do not edit.


/**
 * Server-to-Web routing on the shared `/ws/agents` connection. The client sends
 * ordinary AgentClientMessage frames, including Attach and Detach.
 */
export type AgentRelayMessage = ({
attachmentId: string
paneId: string
/**
 * Unchanged AgentDaemonMessage JSON. Keep additive fields from newer
 * Daemons and avoid re-encoding the full runtime payload in the relay.
 */
text: string
type: "event"
[k: string]: unknown
} | {
attachmentId: string
paneId: string
type: "closed"
[k: string]: unknown
})
