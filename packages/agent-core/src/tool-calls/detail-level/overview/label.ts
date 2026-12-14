import { text } from "@stoa/agent-core/i18n/text";
import { reasoningToolCall, toolCallCard, toolCallFacts } from "@stoa/agent-core/tool-card-data";
import type { FoldedRun, RunSummary } from "./model";

/** What a run of calls did, in the order the sentence names it, by the catalog's phrase for each. */
const PHRASES: [keyof RunSummary, string][] = [
  ["editedFileCount", "toolCallGroup.editedFiles"],
  ["commandCount", "toolCallGroup.commands"],
  ["readFileCount", "toolCallGroup.readFiles"],
  ["searchCount", "toolCallGroup.searches"],
  ["otherToolCount", "toolCallGroup.otherTools"],
];

/** "a", "a and b", "a, b, and c", starting with a capital. */
function listed(phrases: string[]): string {
  const and = text("toolCallGroup.and");
  const last = phrases.pop() ?? "";
  const sentence = !phrases.length
    ? last
    : `${phrases.join(", ")}${phrases.length > 1 ? "," : ""} ${and} ${last}`;
  return sentence.charAt(0).toLocaleUpperCase() + sentence.slice(1);
}

/**
 * Names what a run of calls (or a turn's work) did: how many files it changed and read, commands
 * it ran, searches and other tools, as one sentence. Reasoning alone reads "Thought"; nothing at
 * all, an empty label.
 */
function tallyLabel(summary: RunSummary): string {
  const phrases: string[] = [];
  for (const [field, key] of PHRASES) {
    const count = summary[field];
    if (count > 0) phrases.push(text(`${key}.${count === 1 ? "one" : "other"}`, { count }));
  }
  if (phrases.length) return listed(phrases);
  return summary.thoughtCount > 0 ? text("toolCallGroup.thought") : "";
}

export interface RunLabel {
  label: string;
  secondaryLabel?: string;
  failureLabel?: string;
}

export function runSummaryLabel(summary: RunSummary): RunLabel {
  return {
    label: tallyLabel(summary) || text("turnSummary.details"),
    failureLabel:
      summary.failedCallCount > 0
        ? text("toolCallGroup.failures", { count: summary.failedCallCount })
        : undefined,
  };
}

/** The active step uses the same presentation as the step's own row. */
export function foldedRunLabel(group: FoldedRun, cwd?: string): RunLabel {
  const summary = runSummaryLabel(group.summary);
  const call = group.running;
  if (!call) return summary;
  const shown = toolCallCard(
    call.kind === "thought" ? reasoningToolCall(call.text, false) : toolCallFacts(call, cwd),
  );
  return { ...summary, label: shown.name, secondaryLabel: shown.summary };
}
