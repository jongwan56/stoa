// @vitest-environment jsdom

import { agentFromReport } from "@stoa/agent-core/pane-snapshot";
import type { Toaster } from "@stoa/agent-core/toast";
import type { AgentUsageWarning } from "@stoa/agent-protocol/agent-types";
import { AgentReportSchema } from "@stoa/agent-protocol/pane-wire";
import { describe, expect, test, vi } from "vitest";
import { agentReport, mountView } from "../test-kit";
import { formatUsageWarning, USAGE_WARNING_DURATION_MS, UsageWarningToast } from "./usage-warning";

// The usage warning Claude Code's terminal shows in its footer for a few seconds when it changes
// shows in the Pane's toast for as long (Stoa patch 0030).

const NOW = new Date(2026, 10, 16, 9, 0);
const RESETS_AT = new Date(2026, 10, 20, 15, 0);
const WEEKLY: AgentUsageWarning = {
  limit: "seven_day",
  percentUsed: 94,
  thresholdPercent: null,
  resetsAt: RESETS_AT.toISOString(),
};

describe("the agent's usage warning", () => {
  test("words how much of which limit is used and when it resets, as the terminal does", () => {
    const resets = RESETS_AT.toLocaleString("ko", {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
    expect(formatUsageWarning(WEEKLY, NOW)).toBe(
      `주간 한도의 94%를 사용했습니다 · ${resets}에 초기화`,
    );
    expect(
      formatUsageWarning(
        { limit: "five_hour", percentUsed: null, thresholdPercent: 90, resetsAt: null },
        NOW,
      ),
    ).toBe("5시간 한도의 90% 이상을 사용했습니다");
    expect(
      formatUsageWarning(
        { limit: "overage", percentUsed: null, thresholdPercent: null, resetsAt: null },
        NOW,
      ),
    ).toBe("사용 크레딧 한도에 가까워졌습니다");
  });

  test("shows in the Pane's toast for 8 seconds each time it changes, not in a read-only view", () => {
    const show = vi.fn(() => () => {});
    const toast: Toaster = { show, copied: vi.fn(), error: vi.fn() };
    const view = mountView(UsageWarningToast, {
      warning: WEEKLY as AgentUsageWarning | null,
      toast,
      enabled: true,
    });
    const render = (warning: AgentUsageWarning | null, enabled = true) =>
      view.props.set({ warning, toast, enabled });
    render(WEEKLY);
    render({ ...WEEKLY });
    expect(show).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledWith(
      expect.stringMatching(/^주간 한도의 94%를 사용했습니다/),
      expect.objectContaining({ tone: "warning", visibleMs: USAGE_WARNING_DURATION_MS }),
    );
    render({ ...WEEKLY, percentUsed: 97 });
    expect(show).toHaveBeenCalledTimes(2);
    render(null);
    render({ ...WEEKLY, percentUsed: 99 }, false);
    expect(show).toHaveBeenCalledTimes(2);
  });

  test("comes from the Host's agent snapshot", () => {
    const report = AgentReportSchema.parse({ ...agentReport(), usageWarning: WEEKLY });
    expect(agentFromReport(report, "host").usageWarning).toEqual(WEEKLY);
  });
});
