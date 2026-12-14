import { isTurnTrigger } from "@stoa/agent-core/agent-stream/turn-membership";
import { type GroupableItem, isRunningCall, type ToolCallRun } from "@stoa/agent-core/tool-runs";

/** What a run of work did, counted the way its row names it. Files count once however often touched. */
export type RunSummary = {
  thoughtCount: number;
  editedFileCount: number;
  commandCount: number;
  readFileCount: number;
  searchCount: number;
  otherToolCount: number;
  failedCallCount: number;
};

/** A run of calls folded into one row: what it did and its latest still-running step. */
export type FoldedRun = {
  run: ToolCallRun;
  summary: RunSummary;
  running: GroupableItem | undefined;
};

/** Runtime tools that search the web without a search detail, known by the end of their name. */
const WEB_SEARCH_TOOL = /(?:^|[_.:/])(?:web_search|llm_context)$/i;

type Kind = "edited" | "read" | "command" | "search" | "other";

function kindOf(call: Extract<GroupableItem, { kind: "tool_call" }>): Kind {
  const { detail, metadata, name } = call.payload.data;
  if (detail.type === "edit" || detail.type === "write") return "edited";
  if (detail.type === "read") return "read";
  if (detail.type === "shell") return "command";
  if (detail.type === "search" || WEB_SEARCH_TOOL.test(name.trim())) return "search";
  if (metadata?.acpKind === "edit") return "edited";
  if (metadata?.acpKind === "read") return "read";
  if (metadata?.acpKind === "execute") return "command";
  if (metadata?.acpKind === "search") return "search";
  return "other";
}

function countFiles(
  files: Set<string>,
  call: Extract<GroupableItem, { kind: "tool_call" }>,
): number {
  const { detail, metadata } = call.payload.data;
  const paths = "filePath" in detail ? [detail.filePath] : metadata?.acpPaths;
  if (!Array.isArray(paths) || paths.length === 0) return 1;
  for (const path of paths) if (typeof path === "string") files.add(path);
  return 0;
}

export function summarizeRun(calls: readonly GroupableItem[]): RunSummary {
  let thoughts = 0;
  let commands = 0;
  let searches = 0;
  let others = 0;
  let failed = 0;
  let editsWithoutPath = 0;
  let readsWithoutPath = 0;
  const edited = new Set<string>();
  const read = new Set<string>();
  for (const row of calls) {
    if (row.kind === "thought") {
      thoughts += 1;
      continue;
    }
    // The message that opened the turn is not work the turn did.
    if (isTurnTrigger(row)) continue;
    if (row.payload.data.status === "failed") failed += 1;
    const kind = kindOf(row);
    if (kind === "edited") editsWithoutPath += countFiles(edited, row);
    else if (kind === "read") readsWithoutPath += countFiles(read, row);
    else if (kind === "command") commands += 1;
    else if (kind === "search") searches += 1;
    else others += 1;
  }
  return {
    thoughtCount: thoughts,
    editedFileCount: edited.size + editsWithoutPath,
    commandCount: commands,
    readFileCount: read.size + readsWithoutPath,
    searchCount: searches,
    otherToolCount: others,
    failedCallCount: failed,
  };
}

export function foldRun(run: ToolCallRun): FoldedRun {
  return { run, summary: summarizeRun(run.calls), running: run.calls.findLast(isRunningCall) };
}
