// Generated from Rust protocol schema. Do not edit.


export type ClientMessage = ({
capabilities?: string[]
clientId: string
resumeAfter: GlobalSequence
type: "hello"
versions: VersionRange
[k: string]: unknown
} | {
/**
 * On foreground return, check grants and replay changes after this cursor.
 */
afterSequence?: (GlobalSequence | null)
nonce: string
type: "ping"
[k: string]: unknown
})
export type GlobalSequence = number

export interface VersionRange {
maximum: number
minimum: number
[k: string]: unknown
}
