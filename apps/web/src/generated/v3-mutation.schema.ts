// Generated from Rust protocol schema. Do not edit.


export type MutationCommand = ({
closedItemId: string
type: "closedItemRestore"
[k: string]: unknown
} | {
daemonId: string
name: Name
paneId: string
tabId: string
type: "workspaceCreate"
workspaceId: string
[k: string]: unknown
} | {
name: Name
type: "workspaceRename"
workspaceId: string
[k: string]: unknown
} | {
position: number
type: "workspaceReorder"
workspaceId: string
[k: string]: unknown
} | {
type: "workspaceDelete"
workspaceId: string
[k: string]: unknown
} | {
/**
 * What the first Pane opens; a Terminal when absent.
 */
content?: ({
type: "terminal"
[k: string]: unknown
} | {
type: "git"
[k: string]: unknown
} | {
type: "hostPreview"
url: string
[k: string]: unknown
} | {
provider: string
type: "agentDraft"
[k: string]: unknown
})
name: Name
paneId: string
sourcePaneId?: (string | null)
tabId: string
type: "tabCreate"
workspaceId: string
[k: string]: unknown
} | {
name: Name
tabId: string
type: "tabRename"
[k: string]: unknown
} | {
position: number
tabId: string
type: "tabReorder"
workspaceId: string
[k: string]: unknown
} | {
tabId: string
type: "tabDelete"
[k: string]: unknown
} | {
axis: SplitAxis
/**
 * What the new Pane opens; a Terminal when absent.
 */
content?: ({
type: "terminal"
[k: string]: unknown
} | {
type: "git"
[k: string]: unknown
} | {
type: "hostPreview"
url: string
[k: string]: unknown
} | {
provider: string
type: "agentDraft"
[k: string]: unknown
})
newPaneId: string
paneId: string
ratio: number
tabId: string
type: "tabSplitPane"
[k: string]: unknown
} | {
besidePaneId: string
cwd: string
newTabId?: (string | null)
newWorkspaceId?: (string | null)
paneId: string
sourcePaneId: string
tabId: string
target: unknown
type: "tabOpenWorkPane"
[k: string]: unknown
} | {
cwd: string
newPaneId: string
paneId: string
tabId: string
target: unknown
type: "tabReplaceRootAgentWithDraft"
[k: string]: unknown
} | {
paneId: string
path: string
tabId: string
type: "tabConvertTerminalToGit"
[k: string]: unknown
} | {
paneId: string
provider: string
providerSessionId: string
tabId: string
type: "tabConvertTerminalToRootAgent"
[k: string]: unknown
} | {
paneId: string
provider: string
providerSessionId: string
tabId: string
type: "tabBindRootAgentSession"
[k: string]: unknown
} | {
paneId: string
parentPaneId: string
provider: string
providerSubagentId: string
tabId: string
type: "tabAddSubagentProjection"
[k: string]: unknown
} | {
newTabId?: (string | null)
newWorkspaceId?: (string | null)
paneId: string
provider: string
providerSessionId: string
sourcePaneId: string
tabId: string
type: "tabAddRootAgentFork"
[k: string]: unknown
} | {
daemonId: string
paneId: string
placement: DaemonAgentPanePlacement
provider: string
providerSessionId: string
tabId: string
type: "daemonOpenRootAgentPane"
workspaceId: string
[k: string]: unknown
} | {
paneId: string
tabId: string
type: "tabClosePane"
[k: string]: unknown
} | {
axis: SplitAxis
before: boolean
paneId: string
sourceTabId: string
targetPaneId: string
targetTabId: string
type: "tabMovePane"
workspaceId: string
[k: string]: unknown
} | {
name: Name
paneId: string
sourceTabId: string
tabId: string
type: "tabMovePaneToNewTab"
workspaceId: string
[k: string]: unknown
} | {
position: number
tabId: string
targetWorkspaceId: string
type: "tabMoveToWorkspace"
workspaceId: string
[k: string]: unknown
} | {
name: Name
newWorkspaceId: string
tabId: string
type: "tabMoveToNewWorkspace"
workspaceId: string
[k: string]: unknown
} | {
layout: LayoutNode
tabId: string
type: "tabResizeSplit"
[k: string]: unknown
})
export type Name = string
export type SplitAxis = ("horizontal" | "vertical")
/**
 * Where `stoa pane open` places a new Root Agent Pane on its Host.
 */
export type DaemonAgentPanePlacement = ({
name?: (Name | null)
type: "newWorkspace"
[k: string]: unknown
} | {
type: "newTab"
workspaceId: string
[k: string]: unknown
} | {
paneId: string
type: "beside"
[k: string]: unknown
} | {
paneId: string
type: "below"
[k: string]: unknown
} | {
tabId: string
type: "inTab"
[k: string]: unknown
})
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

export interface MutationRequest {
clientId: string
command: MutationCommand
mutationId: string
preconditions?: RevisionPrecondition[]
[k: string]: unknown
}
export interface RevisionPrecondition {
aggregate: AggregateRef
expectedRevision: Revision
[k: string]: unknown
}
