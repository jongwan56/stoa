import {
  hasMeaningfulToolCallDetail,
  isPendingToolCallDetail,
} from "@stoa/agent-core/tool-disclosure";
import type { ToolCallDetail } from "@stoa/agent-protocol/agent-types";
import { expect, test } from "vitest";

const states = [
  { label: "empty input", detail: { type: "unknown", input: {}, output: null }, meaningful: false },
  {
    label: "partial input",
    detail: { type: "unknown", input: { path: "notes.md" }, output: null },
    meaningful: true,
  },
  {
    label: "matched lines",
    detail: {
      type: "search",
      query: "review",
      toolName: "grep",
      content: "2:review",
      filePaths: ["notes.md"],
    },
    meaningful: true,
  },
  {
    label: "fetched summary",
    detail: { type: "fetch", url: "https://docs.example.net/", result: "Guide summary" },
    meaningful: true,
  },
  {
    label: "setup log from old history",
    detail: {
      type: "worktree_setup",
      branchName: "topic",
      worktreePath: "/work/topic",
      log: "Stored",
      commands: [],
    },
    meaningful: false,
  },
] satisfies { label: string; detail: ToolCallDetail; meaningful: boolean }[];

test.each(states)(
  "$label supplies expandable information: $meaningful",
  ({ detail, meaningful }) => {
    expect(hasMeaningfulToolCallDetail(detail)).toBe(meaningful);
  },
);

test.each(["running", "completed", "failed"] as const)(
  "a call with no tool details waits only while it is running (%s)",
  (status) => {
    const [firstState, secondState] = states;
    if (!firstState || !secondState) throw new Error("expected two fixture states");
    expect(isPendingToolCallDetail({ status, error: null, detail: firstState.detail })).toBe(
      status === "running",
    );
    expect(isPendingToolCallDetail({ status, error: null, detail: secondState.detail })).toBe(
      false,
    );
  },
);
