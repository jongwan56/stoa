// Generated from Rust protocol schema. Do not edit.
export type ProtocolValidator = ((data: unknown) => boolean) & { errors?: readonly unknown[] | null };
export const validateAgentDirectRoute: ProtocolValidator;
export const validateAgentDirectAuth: ProtocolValidator;
export const validateGitResult: ProtocolValidator;
export const validateClientMessage: ProtocolValidator;
export const validateServerMessage: ProtocolValidator;
export const validateDaemonMessage: ProtocolValidator;
export const validateDaemonServerMessage: ProtocolValidator;
export const validateBootstrapSnapshot: ProtocolValidator;
export const validateMutationRequest: ProtocolValidator;
export const validateStoredMutationRequest: ProtocolValidator;
export const validateAgentClientMessage: ProtocolValidator;
export const validateAgentDaemonMessage: ProtocolValidator;
export const validateAgentRelayMessage: ProtocolValidator;
