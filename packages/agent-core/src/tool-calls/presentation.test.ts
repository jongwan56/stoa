import { planOutcome, type ToolCallFacts, toolCallCard } from "@stoa/agent-core/tool-card-data";
import { describe, expect, test } from "vitest";

const card = (call: Partial<ToolCallFacts> & Pick<ToolCallFacts, "toolName">) =>
  toolCallCard({ status: "completed", ...call });

describe("a tool call's row", () => {
  test("names a file it read relative to the agent's folder and opens the file itself", () => {
    const row = card({
      toolName: "Read",
      cwd: "/home/dev/site",
      detail: { type: "read", filePath: "/home/dev/site/docs/intro.md", content: "# Intro" },
    });
    expect(row).toMatchObject({
      name: "Read",
      summary: "docs/intro.md",
      icon: "eye",
      opens: true,
      loading: false,
      filePath: "/home/dev/site/docs/intro.md",
    });
  });

  test("opens to a placeholder while a running call's details are still to come", () => {
    const command = card({
      toolName: "Bash",
      status: "running",
      detail: { type: "shell", command: "" },
    });
    expect(command).toMatchObject({
      loading: true,
      opens: true,
      filePath: null,
      icon: "square_terminal",
    });
    expect(command.summary).toBeUndefined();

    const settled = card({ toolName: "Bash", detail: { type: "shell", command: "" } });
    expect(settled).toMatchObject({ loading: false, opens: false });
  });

  test("opens for a failure's text even when the call reported nothing else", () => {
    const failed = card({
      toolName: "mcp__docs__lookup",
      status: "failed",
      error: "Server unreachable",
      detail: { type: "unknown", input: {}, output: null },
    });
    expect(failed).toMatchObject({
      name: "mcp__docs__lookup",
      opens: true,
      errorText: "Server unreachable",
    });
  });

  test("keeps an MCP tool's exact name and its payload", () => {
    const detail = { type: "unknown", input: { query: "release notes" }, output: null } as const;
    expect(card({ toolName: "mcp__docs__search", detail })).toMatchObject({
      name: "mcp__docs__search",
      detail,
      icon: "wrench",
    });
  });

  test("reads reasoning as 추론", () => {
    const thought = card({
      toolName: "thinking",
      detail: { type: "unknown", input: "Compare both", output: null },
    });
    expect([thought.name, thought.icon]).toEqual(["추론", "brain"]);
  });

  test.each([
    ["message", "Message received"],
    ["finished", "Agent finished"],
    ["errored", "Agent errored"],
  ] as const)("shows an agent's %s message in place of the call's payload", (event, name) => {
    const row = card({
      toolName: "agent_notification",
      detail: { type: "plain_text", text: "ignored" },
      agentMessage: { event, sender: { id: "host:writer", title: "Writer" }, text: "Draft ready." },
    });
    expect(row).toMatchObject({ name, summary: "Writer", icon: "bot" });
    expect(row.detail).toEqual({
      type: "plain_text",
      text: "From agent: host:writer\n\nDraft ready.",
    });
  });

  test("names the sender by its id when it has no title", () => {
    const row = card({
      toolName: "agent_notification",
      agentMessage: { event: "message", sender: { id: "worker-3" }, text: "Done" },
    });
    expect(row.summary).toBe("worker-3");
  });

  test("says a Host's label kind in the Pane's words and a provider's literal label as given", () => {
    const marked = card({
      toolName: "background_task",
      detail: {
        type: "plain_text",
        label: "Background task killed",
        labelText: { kind: "claude.backgroundTask.killed" },
      },
    });
    const literal = card({
      toolName: "background_task",
      detail: { type: "plain_text", label: "Bundle uploaded" },
    });
    expect([marked.summary, literal.summary]).toEqual([
      "백그라운드 작업 중지됨",
      "Bundle uploaded",
    ]);
  });
});

describe("a proposed plan", () => {
  test("is pending while asked, decided by the user's answer, and canceled with its call", () => {
    expect(planOutcome("running", undefined)).toBe("pending");
    expect(planOutcome("completed", { approved: true })).toBe("approved");
    expect(planOutcome("completed", { approved: false })).toBe("rejected");
    expect(planOutcome("canceled", { approved: true })).toBe("canceled");
    expect(planOutcome("completed", undefined)).toBeUndefined();
  });
});
