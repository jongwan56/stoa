// Generated from Rust protocol schema. Do not edit.


export type GitResult = ({
ahead: number
behind: number
branch: string
commits: GitCommit[]
hasMore: boolean
head: string
refs: GitRef[]
remotes: string[]
staged: GitFile[]
type: "workbench"
unstaged: GitFile[]
upstream?: (string | null)
[k: string]: unknown
} | {
files: GitFile[]
type: "files"
[k: string]: unknown
} | {
message: string
type: "operation"
[k: string]: unknown
} | {
branch: string
commits: GitCommit[]
hasMore: boolean
status: string
type: "history"
[k: string]: unknown
} | {
text: string
type: "diff"
[k: string]: unknown
} | {
message: string
type: "error"
[k: string]: unknown
})

export interface GitCommit {
author: string
date: string
oid: string
parents: string[]
refs: string
subject: string
[k: string]: unknown
}
export interface GitRef {
current: boolean
kind: string
name: string
oid: string
[k: string]: unknown
}
export interface GitFile {
path: string
status: string
[k: string]: unknown
}
