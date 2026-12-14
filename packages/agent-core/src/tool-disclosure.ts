/**
 * Whether a tool call has details to open: what the agent reported of it beyond its name, or, for a
 * call still running, the details on their way.
 */
import type { ToolCallDetail } from "@stoa/agent-protocol/agent-types";

/** Whether `value` holds something to read at any depth: a non-blank string, a number, a flag. */
function holdsValue(value: unknown, seen = new Set<object>()): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim() !== "";
  if (typeof value !== "object") return true;
  if (seen.has(value)) return false;
  seen.add(value);
  return Object.values(value).some((child) => holdsValue(child, seen));
}

const anyOf = (...parts: unknown[]) => parts.some(Boolean);
const listed = (...lists: (readonly unknown[] | undefined)[]) =>
  lists.some((list) => (list?.length ?? 0) > 0);

/**
 * Whether the details of a call say anything: a command or its output, a path or text of a file, a
 * query or what it found, a fetched page, a runtime tool's text, a plan, or an unknown tool's input
 * or output. A worktree's setup and a subagent report in their own places, not as details.
 */
export function hasMeaningfulToolCallDetail(detail?: ToolCallDetail): boolean {
  if (!detail) return false;
  switch (detail.type) {
    case "shell":
      return anyOf(detail.command.trim(), detail.output);
    case "read":
    case "write":
      return anyOf(detail.filePath, detail.content);
    case "edit":
      return anyOf(detail.filePath, detail.unifiedDiff, detail.oldString, detail.newString);
    case "search":
      return (
        anyOf(detail.query.trim(), detail.content) ||
        listed(detail.filePaths, detail.webResults, detail.annotations)
      );
    case "fetch":
      return anyOf(detail.url, detail.result, detail.codeText);
    case "plain_text":
      return anyOf(detail.label, detail.text);
    case "plan":
      return detail.text.trim() !== "";
    case "unknown":
      return (
        holdsValue(detail.input) || holdsValue(detail.output) || Boolean(detail.images?.length)
      );
    default:
      return false;
  }
}

/**
 * Whether a running call's details are still to come: it has not failed and reported nothing yet.
 * Its row opens to a placeholder meanwhile.
 */
export function isPendingToolCallDetail(call: {
  detail?: ToolCallDetail;
  status: "executing" | "running" | "completed" | "failed" | "canceled";
  error: unknown;
}): boolean {
  const running = call.status === "running" || call.status === "executing";
  if (!running || call.error != null) return false;
  const kind = call.detail?.type;
  if (kind === "worktree_setup" || kind === "sub_agent") return false;
  return !hasMeaningfulToolCallDetail(call.detail);
}
