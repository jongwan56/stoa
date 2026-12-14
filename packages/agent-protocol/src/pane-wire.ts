/**
 * The messages a Pane and its Agent Host exchange, as one import. The Host builds them as JSON
 * (`apps/daemon/src/agent_host`); these schemas are how the Pane reads and checks them, and fill
 * what an older Host leaves out.
 */
export * from "./pane-attachments.js";
export * from "./pane-files.js";
export * from "./pane-forge.js";
export * from "./pane-replies.js";
export * from "./pane-requests.js";
export * from "./pane-snapshot.js";
export * from "./pane-timeline.js";

/** The Host's capability flags, read by name. */
export type ServerCapabilities = Readonly<Record<string, unknown>>;
