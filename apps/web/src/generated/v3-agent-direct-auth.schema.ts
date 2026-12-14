// Generated from Rust protocol schema. Do not edit.


export type AgentDirectAuth = ({
ticket: string
type: "authorize"
[k: string]: unknown
} | {
expiresAt: number
type: "authorized"
[k: string]: unknown
})
