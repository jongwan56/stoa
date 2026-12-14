import { buildAgentMessageDisplay } from "./agent-message-display.js";
import type { ToolCallTimelineItem } from "./agent-types.js";
import { stripCwdPrefix } from "./path-utils.js";

type ToolCallFacts = "name" | "status" | "error" | "metadata" | "detail" | "agentMessage";

/** A tool call, and the directory its paths are shown relative to. */
export type ToolCallDisplayInput = Pick<ToolCallTimelineItem, ToolCallFacts> & { cwd?: string };

/** How a tool call's row is titled: its name, the one thing it acted on, and its error. */
export interface ToolCallDisplayModel {
  displayName: string;
  summary?: string;
  errorText?: string;
}

type Title = { displayName: string; summary?: string };

/**
 * A provider's tool name in words: `read_file` reads "Read file". A name that is a path, URL, MCP
 * address (`server__tool`) or namespaced (`a:b`, `a.b`) stays as it is.
 */
function spokenName(name: string): string {
  const trimmed = name.trim();
  if (trimmed === "") return name;
  if (/[:./]|__/.test(trimmed)) return trimmed;
  const words = trimmed.split(/[ _-]+/).filter((word) => word !== "");
  const sentence = words.join(" ").toLowerCase();
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** A failed call's error as text: as it is, its `content` text, or its JSON. */
function errorAsText(error: unknown): string | undefined {
  if (error == null) return undefined;
  if (typeof error === "string") return error;
  if (typeof error === "object" && "content" in error && typeof error.content === "string") {
    return error.content;
  }
  try {
    return JSON.stringify(error, null, 2);
  } catch {
    return String(error);
  }
}

function titleOf({ name, detail, metadata, cwd }: ToolCallDisplayInput): Title {
  switch (detail.type) {
    case "shell":
      return { displayName: "Shell", summary: detail.command };
    case "read":
      return { displayName: "Read", summary: stripCwdPrefix(detail.filePath, cwd) };
    case "edit":
      return { displayName: "Edit", summary: stripCwdPrefix(detail.filePath, cwd) };
    case "write":
      return { displayName: "Write", summary: stripCwdPrefix(detail.filePath, cwd) };
    case "search":
      return { displayName: "Search", summary: detail.query };
    case "fetch":
      return { displayName: "Fetch", summary: detail.url };
    case "worktree_setup":
      return { displayName: "Worktree setup", summary: detail.branchName };
    case "sub_agent":
      return {
        displayName: nonEmpty(detail.subAgentType) ?? "Task",
        summary: nonEmpty(detail.description),
      };
    case "plain_text":
      return { displayName: spokenName(name), summary: detail.label };
    case "plan":
      return { displayName: "Plan" };
    case "unknown": {
      const tool = name.trim().toLowerCase();
      if (tool === "task") {
        return { displayName: "Task", summary: nonEmpty(metadata?.subAgentActivity) };
      }
      return { displayName: tool === "thinking" ? "Thinking" : spokenName(name) };
    }
  }
  // A detail type from a newer Host.
  return { displayName: spokenName(name) };
}

/**
 * A tool call's title. A call that delivered another agent's message is titled by that message;
 * a `terminal` call is "Terminal" whatever it ran; any other is titled by what it did.
 */
export function buildToolCallDisplayModel(call: ToolCallDisplayInput): ToolCallDisplayModel {
  const delivered = call.agentMessage && buildAgentMessageDisplay(call.agentMessage);
  const title = delivered || titleOf(call);
  const terminal = !delivered && call.name.trim().toLowerCase() === "terminal";
  const model: ToolCallDisplayModel = { displayName: terminal ? "Terminal" : title.displayName };
  if (title.summary) model.summary = title.summary;
  const errorText = call.status === "failed" ? errorAsText(call.error) : undefined;
  if (errorText) model.errorText = errorText;
  return model;
}
