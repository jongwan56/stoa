import { text } from "@stoa/agent-core/i18n/text";
import { encodeImagesForAgent } from "@stoa/agent-core/pane-attachments";
import type { AgentSessionConfig } from "@stoa/agent-protocol/agent-types";
import type { StoaDaemonClient } from "./client";
import type { PendingCreateAttempt } from "./create-agent";
import { draftCreationKey } from "./draft-request-id";
import type { DraftSetup } from "./draft-setup";

type DraftSelection = Pick<
  DraftSetup,
  | "selectedProvider"
  | "chosen"
  | "effectiveModeId"
  | "effectiveModelId"
  | "effectiveThinkingOptionId"
  | "providerOptions"
>;

export async function sendDraftToHost({
  host,
  workspaceId,
  directory,
  cwd,
  prompt,
  selection,
}: {
  host: StoaDaemonClient | null;
  workspaceId: string;
  directory: string | null;
  cwd: string;
  prompt: PendingCreateAttempt;
  selection: DraftSelection;
}) {
  if (!directory) throw new Error(text("workspaceSetup.errors.directoryRequired"));
  if (!workspaceId) throw new Error(text("workspaceSetup.errors.workspaceIdRequired"));
  if (!host) throw new Error(text("providerSelection.readiness.hostDisconnected"));
  const provider = selection.selectedProvider;
  if (!provider) throw new Error(text("workspaceSetup.errors.selectModel"));

  const config: AgentSessionConfig = { provider, cwd };
  const { chosen, effectiveModeId, effectiveModelId, effectiveThinkingOptionId, providerOptions } =
    selection;
  // Leave the choice to the provider where the user has not set a value.
  if (chosen.modeId && effectiveModeId) config.modeId = effectiveModeId;
  if (chosen.model && effectiveModelId) config.model = effectiveModelId;
  if (chosen.thinkingOptionId && effectiveThinkingOptionId)
    config.thinkingOptionId = effectiveThinkingOptionId;
  if (providerOptions) config.providerOptions = providerOptions;

  const images = await encodeImagesForAgent(prompt.images);
  const command = {
    config,
    workspaceId,
    initialPrompt: prompt.text,
    clientMessageId: prompt.clientMessageId,
    ...(images?.length ? { images } : {}),
    ...(prompt.attachments?.length ? { attachments: prompt.attachments } : {}),
  };
  return host.createAgent({
    ...command,
    idempotencyKey: draftCreationKey(prompt.draftId, command),
  });
}
