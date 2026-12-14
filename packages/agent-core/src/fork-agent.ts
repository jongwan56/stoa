import { text } from "@stoa/agent-core/i18n/text";
import { getServices } from "@stoa/agent-core/services";
import type { Toaster } from "@stoa/agent-core/toast";
import type { ForkBoundary, ForkTarget } from "./fork-boundary";

/**
 * The Fork menu's action: the agent's own fork of its native session, which the Pane's Host
 * `serverId` performs, opening at `target`. A finished turn's menu gives the answer it forks at; a
 * running turn's menu gives none. Stoa does not imitate a fork for an agent that has none; the
 * menu is offered only where the Host reports `nativeSessionFork` (the Pane model's features). A
 * fork the Host could not make says so in `toast`.
 */
export async function forkAgent(
  serverId: string,
  target: ForkTarget,
  boundary?: ForkBoundary,
  toast?: Toaster | null,
): Promise<void> {
  const forked = await getServices(serverId)
    .forkSession({ target, boundary })
    .catch(() => false);
  if (!forked) toast?.error(text("message.actions.forkUnavailable"));
}
