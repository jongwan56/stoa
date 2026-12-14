import { agentText } from "@stoa/agent-core/agent-text";
import type { Toaster } from "@stoa/agent-core/toast";
import type { AgentProviderNotice } from "@stoa/agent-protocol/agent-types";

/** How long a provider's warning stays, in ms: longer than a toast's usual 2.2 seconds. */
const WARNING_MS = 5_000;

/**
 * Shows what the provider said about a change the user made, in the App's language when the
 * runtime gave its words (patch 0032): an error as an error, a warning for five seconds.
 */
export function toastProviderNotice(toaster: Toaster, notice?: AgentProviderNotice | null): void {
  if (!notice) return;
  const message = agentText(notice.messageText, notice.message);
  if (notice.type === "error") toaster.error(message);
  else if (notice.type === "warning")
    toaster.show(message, { tone: "warning", visibleMs: WARNING_MS });
  else toaster.show(message, { tone: notice.type });
}
