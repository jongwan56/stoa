/**
 * Task lists that providers keep through tool calls: Claude's `TodoWrite` (`todos`, each with its
 * `content`, `status` and `activeForm`) and Codex's `update_plan` (`plan`, each with its `step` and
 * `status`). Their CLIs draw these as a task list, not as calls.
 */
import type { TodoEntry } from "./transcript-types";

const STATES = ["pending", "in_progress", "completed"] as const;
export type TaskStatus = (typeof STATES)[number];

const LISTS = {
  todowrite: { list: "todos", words: "content", strict: true },
  updateplan: { list: "plan", words: "step", strict: false },
} as const;

/** `value`'s fields when it is a plain object. */
const fieldsOf = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/**
 * The tasks a call writes, in order, each with its words, its state and, for Claude, the words for
 * it while in progress ("Running checks"); null when the call keeps no task list or its list is not
 * one. A plan step without a known state waits; a Claude task without one makes the list unreadable.
 */
export function taskListFromToolCall(tool: string, input: unknown): TodoEntry[] | null {
  const name = tool.toLowerCase().replace(/[\s._-]+/g, "");
  const shape = name === "todowrite" || name === "updateplan" ? LISTS[name] : null;
  const entries = shape && fieldsOf(input)?.[shape.list];
  if (!shape || !Array.isArray(entries)) return null;
  const tasks: TodoEntry[] = [];
  for (const written of entries) {
    const fields = fieldsOf(written);
    const words = fields?.[shape.words];
    if (typeof words !== "string") return null;
    const known = (STATES as readonly unknown[]).includes(fields?.status);
    if (!known && shape.strict) return null;
    const status = (known ? fields?.status : "pending") as TaskStatus;
    const text = words.trim();
    // A plan step without words is no step; Claude's list keeps every task it wrote.
    if (!text && !shape.strict) continue;
    const task: TodoEntry = { text: text || words, completed: status === "completed", status };
    const active = fields?.activeForm;
    if (typeof active === "string" && active.trim()) task.activeForm = active.trim();
    tasks.push(task);
  }
  return tasks;
}
