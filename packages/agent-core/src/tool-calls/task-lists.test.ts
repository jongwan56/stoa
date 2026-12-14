import { taskListFromToolCall } from "@stoa/agent-core/tool-result";
import { describe, expect, test } from "vitest";

describe("a task list kept through a tool call", () => {
  test("Claude's TodoWrite keeps each task's words, state and words while in progress", () => {
    const todos = [
      { content: "Read the code", status: "completed", activeForm: "Reading the code" },
      { content: "Run checks", status: "in_progress", activeForm: "Running checks" },
      { content: "Write notes", status: "pending", activeForm: "Writing notes" },
    ];
    expect(taskListFromToolCall("TodoWrite", { todos })).toEqual([
      {
        text: "Read the code",
        completed: true,
        status: "completed",
        activeForm: "Reading the code",
      },
      { text: "Run checks", completed: false, status: "in_progress", activeForm: "Running checks" },
      { text: "Write notes", completed: false, status: "pending", activeForm: "Writing notes" },
    ]);
  });

  test("Codex's plan update keeps its steps, an unknown state waiting", () => {
    const plan = [
      { step: "Plan", status: "in_progress" },
      { step: "Ship", status: "blocked" },
      { step: "  ", status: "pending" },
    ];
    expect(taskListFromToolCall("update_plan", { plan })).toEqual([
      { text: "Plan", completed: false, status: "in_progress" },
      { text: "Ship", completed: false, status: "pending" },
    ]);
  });

  test("is not read from other calls or from a list that is not one", () => {
    expect(taskListFromToolCall("Bash", { todos: [] })).toBeNull();
    expect(taskListFromToolCall("TodoWrite", { todos: "none" })).toBeNull();
    expect(
      taskListFromToolCall("TodoWrite", { todos: [{ content: 3, status: "pending" }] }),
    ).toBeNull();
    // Claude always gives a state; without one the list is not Claude's.
    expect(taskListFromToolCall("todo_write", { todos: [{ content: "Read" }] })).toBeNull();
  });
});
