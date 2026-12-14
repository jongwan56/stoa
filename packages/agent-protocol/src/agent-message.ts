import { z } from "zod";
import { maybeFlag, text } from "./pane-fields.js";

const named = text.min(1);

/**
 * A message one agent delivered to another through a tool call, told by what happened to the
 * sender, apart from how a provider wraps it or the conversation draws it.
 */
export const AgentMessageSchema = z.object({
  event: z.enum(["message", "finished", "errored", "permission-required", "closed"]),
  sender: z.object({ id: named, serverId: named.optional(), title: named.optional() }),
  text,
});

export type AgentMessage = z.output<typeof AgentMessageSchema>;

/**
 * The agent a provider records a user message for: a subagent's message or hand-back report, or
 * another session's message to this one. The message's text is the body the provider shows, never
 * the envelope the model reads.
 */
export const UserMessageSenderSchema = z.object({
  kind: z.literal("agent"),
  name: named,
  taskId: named.optional(),
  handback: maybeFlag,
  /** The main agent that started a subagent, which the App names (Stoa patch 0047). */
  role: z.literal("coordinator").optional().catch(undefined),
});

export type UserMessageSender = z.output<typeof UserMessageSenderSchema>;
