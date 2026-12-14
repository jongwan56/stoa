/**
 * How the Composer track shows an agent's subagents: a pill counting what fails and what runs, and
 * a line for each subagent naming its task over the facts its provider gave.
 */
import { text } from "@stoa/agent-core/i18n/text";
import { ownTitle } from "@stoa/agent-core/pane-descriptor";
import type { SidebarStateBucket } from "@stoa/agent-core/utils/sidebar-agent-state";
import type { SubagentRow } from "./select";

type Status = SubagentRow["status"];

/** Done, failed or canceled: what archiving the finished subagents takes off the track. */
export function hasFinished(status: Status): boolean {
  return status === "completed" || status === "failed" || status === "canceled";
}

export function finishedCount(rows: readonly SubagentRow[]): number {
  return rows.filter((row) => hasFinished(row.status)).length;
}

export interface SubagentLine {
  /** Its task, else its role; empty until the provider names either. */
  label: string;
  /** The provider's facts, else its role under a named task. */
  facts: string;
  /** The status mark: running, failed, or done for the rest. */
  bucket: SidebarStateBucket;
}

export function subagentLine(row: SubagentRow): SubagentLine {
  const task = ownTitle(row.description);
  const role = ownTitle(row.title);
  return {
    label: task ?? role ?? "",
    facts: ownTitle(row.subtitle) ?? (task ? (role ?? "") : ""),
    bucket: row.status === "running" || row.status === "failed" ? row.status : "done",
  };
}

/** One part of a track pill: a count's words after its mark. */
export interface PillSegment {
  /** The running ring, a state's dot, or the warning sign before a count of warnings; none for `null`. */
  bucket: SidebarStateBucket | "warning" | null;
  /** Kept short enough to share one line with the pill's other parts: "1 failed", "2/7 tasks". */
  text: string;
}

export interface SubagentPill {
  segments: PillSegment[];
  /** The pill's name: its segments' words in order. */
  label: string;
}

/**
 * The pill: how many fail and how many run, failures first; when none does either, how many
 * subagents there are.
 */
export function subagentPill(rows: readonly SubagentRow[]): SubagentPill {
  const failed = rows.filter((row) => row.status === "failed").length;
  const running = rows.filter((row) => row.status === "running").length;
  const segments: PillSegment[] = [];
  if (failed)
    segments.push({ bucket: "failed", text: text("subagents.pillLabelFailed", { count: failed }) });
  if (running)
    segments.push({
      bucket: "running",
      text: text("subagents.pillLabelWorking", { count: running }),
    });
  if (!segments.length) {
    const key = rows.length === 1 ? "subagents.pillLabelOne" : "subagents.pillLabelMany";
    segments.push({ bucket: null, text: text(key, { count: rows.length }) });
  }
  return { segments, label: segments.map((segment) => segment.text).join(", ") };
}
