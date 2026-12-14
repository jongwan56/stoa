import type { AgentMessage } from "@stoa/agent-protocol/agent-message";
import type { ToolCallDetail, ToolCallIconName } from "@stoa/agent-protocol/agent-types";

/** Glyphs the UI can infer in addition to the ones a Host can attach to a tool call. */
export type ToolCallGlyph = ToolCallIconName | "globe" | "image" | "list_todo" | "question";

/** The icon for each kind of details a tool call carries. */
const BY_DETAIL = {
  shell: "square_terminal",
  worktree_setup: "square_terminal",
  read: "eye",
  edit: "pencil",
  write: "pencil",
  search: "search",
  fetch: "globe",
  sub_agent: "bot",
  plan: "list_todo",
  image_generation: "image",
  plain_text: "wrench",
  unknown: "wrench",
} satisfies Record<ToolCallDetail["type"], ToolCallGlyph>;

/**
 * The icon a tool call's row and sheet draw: a robot for a message between agents or a subagent's
 * task, a question for a request for input (including stored calls marked "brain"), the icon a
 * plain-text detail names, and otherwise the one for the tool or its kind of details.
 */
export function toolCallIcon(
  toolName: string,
  detail?: ToolCallDetail,
  sender?: AgentMessage,
): ToolCallGlyph {
  if (sender) return "bot";
  const tool = toolName.trim().toLowerCase();
  if (
    tool === "request_user_input" ||
    tool === "request_user_input_async" ||
    tool === "ask_question"
  ) {
    return "question";
  }
  if (detail?.type === "plain_text" && detail.icon) return detail.icon;
  if (tool === "task") return "bot";
  if (tool === "speak") return "mic_vocal";
  if (tool === "thinking" && (!detail || detail.type === "unknown")) return "brain";
  return BY_DETAIL[detail?.type ?? "unknown"];
}
