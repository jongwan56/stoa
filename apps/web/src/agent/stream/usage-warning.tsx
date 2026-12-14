import { text, textLanguage } from "@stoa/agent-core/i18n/text";
import type { Toaster } from "@stoa/agent-core/toast";
import type { AgentUsageWarning } from "@stoa/agent-protocol/agent-types";
import { type Accessor, type Child, effect, untrack } from "@stoa/view";

/** How long the warning stays: Claude Code's footer notice lasts 8 seconds. */
export const USAGE_WARNING_DURATION_MS = 8000;

const LIMIT_KEYS: Record<string, string> = {
  five_hour: "fiveHour",
  seven_day: "weekly",
  seven_day_opus: "opus",
  seven_day_sonnet: "sonnet",
  seven_day_overage_included: "fable",
  overage: "usageCredits",
};

function formatResetTime(resetsAt: string, now: Date): string | null {
  const date = new Date(resetsAt);
  if (Number.isNaN(date.getTime())) return null;
  const sameDay = date.toDateString() === now.toDateString();
  return date.toLocaleString(
    textLanguage,
    sameDay
      ? { hour: "numeric", minute: "2-digit" }
      : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" },
  );
}

/**
 * The warning as the agent's terminal words it: how much of which limit is used (or the threshold
 * passed, or that it is near), then when it resets (Stoa patch 0030).
 */
export function formatUsageWarning(warning: AgentUsageWarning, now = new Date()): string {
  const limit = text(`agentStream.usageWarning.limits.${LIMIT_KEYS[warning.limit] ?? "other"}`);
  const usage =
    warning.percentUsed !== null
      ? text("agentStream.usageWarning.used", { percent: warning.percentUsed, limit })
      : warning.thresholdPercent !== null
        ? text("agentStream.usageWarning.over", { percent: warning.thresholdPercent, limit })
        : text("agentStream.usageWarning.near", { limit });
  const resets = warning.resetsAt ? formatResetTime(warning.resetsAt, now) : null;
  return resets ? `${usage} · ${text("agentStream.usageWarning.resets", { time: resets })}` : usage;
}

/**
 * Shows the agent's usage warning in the Pane's toast for as long as the terminal's footer would
 * each time the warning changes, as the agent's terminal shows it. A conversation only being read
 * shows none. It draws nothing itself.
 */
export function UsageWarningToast(
  props: Accessor<{
    warning: AgentUsageWarning | null;
    toast: Toaster | null | undefined;
    enabled: boolean;
  }>,
): Child {
  let last: string | null = null;
  effect(() => {
    const { warning, toast, enabled } = props();
    const said = warning ? JSON.stringify(warning) : null;
    if (!enabled || !toast || said === last) return;
    last = said;
    if (warning)
      untrack(() =>
        toast.show(formatUsageWarning(warning), {
          tone: "warning",
          visibleMs: USAGE_WARNING_DURATION_MS,
          testID: "usage-warning-toast",
        }),
      );
  });
  return null;
}
