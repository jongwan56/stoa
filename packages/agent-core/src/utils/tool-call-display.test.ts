import { buildToolCallDisplayModel } from "@stoa/agent-protocol/tool-call-display";
import { expect, test } from "vitest";

type DisplayInput = Parameters<typeof buildToolCallDisplayModel>[0];
const checkout = "/work/tree";
const run = "cargo check --locked";
const known = { status: "completed", error: null, cwd: checkout } as const;

const cases = [
  {
    name: "exec_command",
    detail: { type: "shell", command: run },
    label: "Shell",
    summary: run,
  },
  {
    name: "read_file",
    detail: { type: "read", filePath: `${checkout}/notes/status.md` },
    label: "Read",
    summary: "notes/status.md",
  },
  {
    name: "task",
    detail: {
      type: "sub_agent",
      subAgentType: "Analyze",
      description: "Compare the output",
      log: "Loaded README",
    },
    label: "Analyze",
    summary: "Compare the output",
  },
  {
    name: "worktree_setup",
    detail: {
      type: "worktree_setup",
      branchName: "topic/ready",
      worktreePath: "/work/topic",
      log: "Preparing",
      commands: [
        { index: 1, command: run, cwd: "/work/topic", log: "", status: "running", exitCode: null },
      ],
    },
    label: "Worktree setup",
    summary: "topic/ready",
  },
  {
    name: "refresh_workspace_state",
    detail: { type: "unknown", input: { command: run }, output: null },
    label: "Refresh workspace state",
  },
  {
    name: "terminal",
    detail: { type: "plain_text", icon: "square_terminal" },
    label: "Terminal",
  },
  {
    name: "terminal",
    detail: { type: "plain_text", label: run, icon: "square_terminal" },
    label: "Terminal",
    summary: run,
  },
] satisfies { name: string; detail: DisplayInput["detail"]; label: string; summary?: string }[];

test.each(cases)(
  "$name projects the typed Host detail into $label",
  ({ name, detail, label, summary }) => {
    const projected = buildToolCallDisplayModel({ ...known, name, detail });
    expect(projected.displayName).toBe(label);
    expect(projected.summary).toBe(summary);
  },
);

test("untyped input stays out of the summary while the reported error stays readable", () => {
  const report = { message: "Working directory disappeared", code: "ENOENT" };
  const result = buildToolCallDisplayModel({
    name: "exec_command",
    status: "failed",
    error: report,
    detail: { type: "unknown", input: { command: run }, output: null },
  });
  expect(result.displayName).toBe("Exec command");
  expect(result.summary).toBeUndefined();
  expect(result.errorText).toBe(JSON.stringify(report, null, 2));
});
