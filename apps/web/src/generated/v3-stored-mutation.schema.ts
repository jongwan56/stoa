// Generated from Rust protocol schema. Do not edit.


export type StoredNameCommand = ({
position: number
type: "workspaceReorder"
workspaceId: string
} | {
position: number
tabId: string
type: "tabReorder"
workspaceId: string
} | {
axis: SplitAxis
before: boolean
paneId: string
sourceTabId: string
targetPaneId: string
targetTabId: string
type: "tabMovePane"
workspaceId: string
} | {
name?: (Sealed | null)
paneId: string
sourceTabId: string
tabId: string
type: "tabMovePaneToNewTab"
workspaceId: string
} | {
position: number
tabId: string
targetWorkspaceId: string
type: "tabMoveToWorkspace"
workspaceId: string
} | {
name?: (Sealed | null)
newWorkspaceId: string
tabId: string
type: "tabMoveToNewWorkspace"
workspaceId: string
} | {
layout: LayoutNode
tabId: string
type: "tabResizeSplit"
} | {
besidePaneId: string
content: StoredPaneContent
newTabId?: (string | null)
newWorkspaceId?: (string | null)
paneId: string
sourcePaneId: string
tabId: string
type: "tabOpenWorkPane"
} | {
content: StoredPaneContent
contexts: {
[k: string]: Sealed
}
newPaneId: string
paneId: string
summary: Sealed
tabId: string
type: "tabReplaceRootAgentWithDraft"
} | {
axis: SplitAxis
content: StoredPaneContent
newPaneId: string
paneId: string
ratio: number
tabId: string
type: "tabSplitPane"
} | {
contexts: {
[k: string]: Sealed
}
summary: Sealed
type: "workspaceDelete"
workspaceId: string
} | {
contexts: {
[k: string]: Sealed
}
summary: Sealed
tabId: string
type: "tabDelete"
} | {
contexts: {
[k: string]: Sealed
}
paneId: string
summary: Sealed
tabId: string
type: "tabClosePane"
} | {
closedItemId: string
type: "closedItemRestore"
} | {
daemonId: string
name?: (Sealed | null)
paneId: string
tabId: string
type: "workspaceCreate"
workspaceId: string
} | {
name?: (Sealed | null)
type: "workspaceRename"
workspaceId: string
} | {
content: StoredPaneContent
name?: (Sealed | null)
paneId: string
sourcePaneId?: (string | null)
tabId: string
type: "tabCreate"
workspaceId: string
} | {
name?: (Sealed | null)
tabId: string
type: "tabRename"
})
export type SplitAxis = ("horizontal" | "vertical")
/**
 * An opaque, versioned value. Only endpoints have the key to authenticate its contents.
 */
export type Sealed = string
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

export interface StoredMutationRequest {
clientId: string
command: StoredNameCommand
mutationId: string
preconditions?: RevisionPrecondition[]
[k: string]: unknown
}
export interface StoredPaneContent {
sealed?: (Sealed | null)
sessionTag?: (SealedTag | null)
structure: PaneStructure
subagentTag?: (SealedTag | null)
[k: string]: unknown
}
export interface RevisionPrecondition {
aggregate: AggregateRef
expectedRevision: Revision
[k: string]: unknown
}
