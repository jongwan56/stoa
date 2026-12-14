import { agentReport } from "@stoa/agent-core/pane-fixtures";
import { agentFromReport } from "@stoa/agent-core/pane-snapshot";
import { AgentReportSchema } from "@stoa/agent-protocol/pane-wire";
import { expect, test } from "vitest";

/** The agent a Host reports with `fields`, as the Pane keeps it. */
const reported = (fields: Record<string, unknown>) =>
  agentFromReport(AgentReportSchema.parse({ ...agentReport(), ...fields }), "stoa:pane");

const failedServer = {
  status: "failed",
  error: "MCP client for `wiki` failed",
  signInRequired: false,
};

test("the agent's warnings are the Host's list, not the MCP servers' own field repeating it", () => {
  const warnings = [
    { source: "startup", details: [{ message: "Experimental features enabled" }] },
    { source: "mcpServer", server: "wiki", reports: [failedServer] },
    {
      source: "warning",
      details: [{ message: "Strict review", text: { kind: "codex.warnings.strictReview" } }],
    },
  ];
  const repeated = [{ server: "wiki", reports: [failedServer] }];
  expect(reported({ warnings, mcpStartupWarnings: repeated }).warnings).toEqual(warnings);
});

test("a Host that reports no warnings leaves the agent with none", () => {
  expect(reported({}).warnings).toEqual([]);
});

test("a warning of a kind this App does not know drops out, and the rest stay", () => {
  const known = { source: "deprecation", details: [{ message: "`bar` is deprecated." }] };
  const unknown = { source: "telemetry", details: [{ message: "From a newer Host" }] };
  expect(reported({ warnings: [unknown, known] }).warnings).toEqual([known]);
});

test("the turn a Host reports running is the agent's turn, with no stop asked for", () => {
  const startedAt = "2026-11-20T08:00:00.000Z";
  expect(reported({ activeTurn: { turnId: "t-4", startedAt } }).turn).toEqual({
    current: { turnId: "t-4", startedAt: new Date(startedAt) },
    stopRequest: null,
  });
  expect(reported({}).turn).toEqual({ current: null, stopRequest: null });
});
