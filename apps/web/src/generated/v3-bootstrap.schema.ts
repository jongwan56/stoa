// Generated from Rust protocol schema. Do not edit.


export type AgentTurnState = ("idle" | "running" | "completed" | "failed" | "interrupted" | "recovering" | "unavailable")
export type Name = string
export type Revision = number
export type DaemonConnectionStatus = ("online" | "reconnecting" | "offline")
/**
 * An opaque, versioned value. Only endpoints have the key to authenticate its contents.
 */
export type Sealed = string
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

export interface BootstrapSnapshot {
agentStatuses?: AgentPaneStatus[]
daemons: DaemonProjection[]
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
export interface DaemonProjection {
id: string
lastSeenAt?: (string | null)
name: Name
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
name: Name
revision: Revision
tabIds: string[]
[k: string]: unknown
}
