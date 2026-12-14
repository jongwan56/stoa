/**
 * What a tool call's row shows: its name, what it acted on, its icon, its details, and whether the
 * row opens, waits for details or offers to open a file. A call that carries a message between
 * agents shows that message instead of its own payload.
 */
import { text } from "@stoa/agent-core/i18n/text";
import { extractToolCallFilePath } from "@stoa/agent-core/utils/extract-tool-call-file-path";
import { type ToolCallGlyph, toolCallIcon } from "@stoa/agent-core/utils/tool-call-icon-name";
import type { AgentMessage } from "@stoa/agent-protocol/agent-message";
import { buildAgentMessageDisplay } from "@stoa/agent-protocol/agent-message-display";
import type { ToolCallDetail } from "@stoa/agent-protocol/agent-types";
import { buildToolCallDisplayModel } from "@stoa/agent-protocol/tool-call-display";
import { agentText } from "./agent-text";
import { hasMeaningfulToolCallDetail, isPendingToolCallDetail } from "./tool-disclosure";
import type { ToolCallItem } from "./transcript-types";

export type ToolCallStatus = "executing" | "running" | "completed" | "failed" | "canceled";

export interface ToolCallFacts {
  toolName: string;
  status: ToolCallStatus;
  error?: unknown;
  detail?: ToolCallDetail;
  agentMessage?: AgentMessage;
  cwd?: string;
  metadata?: Record<string, unknown>;
}

export function toolCallFacts(item: ToolCallItem, cwd?: string): ToolCallFacts {
  const { name, status, error, detail, agentMessage, metadata } = item.payload.data;
  return { toolName: name, status, error, detail, agentMessage, metadata, cwd };
}

export function reasoningToolCall(content: string, ready: boolean): ToolCallFacts {
  return {
    toolName: "thinking",
    status: ready ? "completed" : "executing",
    detail: { type: "unknown", input: content, output: null },
  };
}

export interface ToolCallCard {
  /** The tool's name as the row shows it; reasoning reads Thinking. */
  name: string;
  /** What the call acted on, after its name. */
  summary?: string;
  icon: ToolCallGlyph;
  /** The details the row opens to; a message between agents replaces the call's own. */
  detail?: ToolCallDetail;
  errorText?: string;
  /** Running without details yet: the row opens to a placeholder. */
  loading: boolean;
  /** Whether pressing the row opens anything. */
  opens: boolean;
  /** The file the call read, wrote or edited, which the row offers to open. */
  filePath: string | null;
}

const nothing: ToolCallDetail = { type: "unknown", input: null, output: null };

export function toolCallCard(call: ToolCallFacts): ToolCallCard {
  const { toolName, status, agentMessage } = call;
  const error = call.error ?? null;
  const detail = agentMessage ? buildAgentMessageDisplay(agentMessage).detail : call.detail;
  const shown = buildToolCallDisplayModel({
    name: toolName,
    detail: detail ?? nothing,
    status: status === "executing" ? "running" : status,
    error,
    agentMessage,
    cwd: call.cwd,
    metadata: call.metadata,
  });
  const reasoning = toolName === "thinking" && shown.displayName === "Thinking";
  const labelText = detail?.type === "plain_text" ? detail.labelText : undefined;
  const loading = isPendingToolCallDetail({ detail, status, error });
  return {
    name:
      detail?.type === "image_generation"
        ? text("agentStream.imageGeneration.title")
        : reasoning
          ? text("message.reasoning.title")
          : shown.displayName,
    summary: labelText ? agentText(labelText, shown.summary ?? "") : shown.summary,
    icon: toolCallIcon(toolName, detail, agentMessage),
    detail,
    errorText: shown.errorText,
    loading,
    opens: loading || Boolean(error) || hasMeaningfulToolCallDetail(detail),
    filePath: extractToolCallFilePath(detail),
  };
}

/** Where a plan the agent proposed stands. */
export type PlanState = "pending" | "approved" | "rejected" | "canceled";

/**
 * How a plan the agent proposed stands, from its call: canceled with the call, decided once the
 * user approved or rejected it, pending while it runs.
 */
export function planOutcome(
  status: ToolCallStatus,
  metadata: Record<string, unknown> | undefined,
): PlanState | undefined {
  if (status === "canceled") return "canceled";
  const approved = metadata?.approved;
  if (typeof approved === "boolean") return approved ? "approved" : "rejected";
  return status === "running" || status === "executing" ? "pending" : undefined;
}
