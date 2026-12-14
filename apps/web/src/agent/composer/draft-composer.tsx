/**
 * A new agent's draft's Composer, with a line above it when the Host refused to create the agent.
 * Its first send asks the Host to create the agent with the draft's choices, the prompt as its
 * first message (`create_agent_request`), and hands the Pane over to the new agent. The draft's
 * choices (provider, model, mode, effort, options) and its working directory come in `setup`.
 */
import type { ContextAttachment } from "@stoa/agent-core/attachments/types";
import { paneDraft } from "@stoa/agent-core/composer-draft";
import {
  clearContextAttachments,
  draftAttachmentScopeKey,
  workspaceContextScope,
} from "@stoa/agent-core/context-attachments";
import { paneAgentCreation } from "@stoa/agent-core/create-agent";
import { composerDraftKey } from "@stoa/agent-core/draft-key";
import { draftSubmissionError } from "@stoa/agent-core/draft-provider";
import type { DraftSetup } from "@stoa/agent-core/draft-setup";
import { sendDraftToHost } from "@stoa/agent-core/draft-submit";
import type { LocalCommand } from "@stoa/agent-core/local-commands";
import { openPaneChanges } from "@stoa/agent-core/navigation";
import type { PaneModel } from "@stoa/agent-core/pane-model";
import type { ShortcutRouter } from "@stoa/agent-core/shortcut-router";
import type { AgentReport } from "@stoa/agent-protocol/pane-wire";
import { type Accessor, type Child, computed, onCleanup, Show, untrack } from "@stoa/view";
import { Alert } from "@/ui/alert";
import type { Toaster } from "../shell/toast";
import { Composer, narrowComposer } from "./composer";
import type { PaneComposer } from "./editing-session";

export type { DraftSetup };

export interface DraftComposerProps {
  model: PaneModel;
  serverId: string;
  workspaceId: string;
  tabId: string;
  draftId: string;
  /** Where the agent will work, if known: the draft's own choice or the workspace's. */
  directory: Accessor<string | null>;
  setup: Accessor<DraftSetup>;
  session: PaneComposer;
  paneFocused: Accessor<boolean>;
  toast: Toaster;
  keys: ShortcutRouter;
  created(agent: AgentReport): void;
  runCommand?(command: LocalCommand): Promise<void>;
}

export function DraftComposer(props: DraftComposerProps): Child {
  const { model, serverId, workspaceId, draftId } = props;
  const draft = paneDraft(composerDraftKey({ serverId, agentId: props.tabId, draftId }));
  onCleanup(draft.attach());
  const draftScope = draftAttachmentScopeKey(draftId);
  const scopes = computed(
    () =>
      [
        draftScope,
        workspaceContextScope({ serverId, cwd: props.setup().workingDir, workspaceId }),
      ].filter(Boolean),
    { equals: (a, b) => a.join("\n") === b.join("\n") },
  );
  const creation = paneAgentCreation({
    draftId,
    serverId,
    workspaceId,
    model,
    validate: () => {
      const setup = untrack(props.setup);
      return draftSubmissionError({
        connected: untrack(model.client) !== null,
        cwd: untrack(props.directory),
        availableProviders: setup.providerDefinitions.length,
        provider: setup.selectedProvider,
        loading: setup.isModelLoading,
      });
    },
    create(prompt, cwd) {
      const focused = document.activeElement;
      if (focused instanceof HTMLElement) focused.blur();
      return sendDraftToHost({
        host: untrack(model.client),
        workspaceId,
        directory: untrack(props.directory),
        cwd,
        prompt,
        selection: untrack(props.setup),
      });
    },
    created(agent) {
      draft.clear("sent");
      clearContextAttachments(draftScope);
      props.created(agent);
    },
  });

  let focusField: (() => void) | undefined;
  const layout = narrowComposer();
  const openAttachment = (attachment: ContextAttachment) => {
    if (attachment.kind === "review") openPaneChanges(serverId);
  };

  return (
    <div ref={(element) => layout.measure(element)} class="flex min-h-0 min-w-0 grow flex-col">
      <Show when={creation.failure}>
        <div class="flex shrink-0 justify-center px-4 pb-2">
          <Alert class="w-full max-w-(--container-composer)">{creation.failure}</Alert>
        </div>
      </Show>
      <Composer
        model={model}
        serverId={serverId}
        agentId={props.tabId}
        workspaceId={workspaceId}
        cwd={() => props.setup().workingDir}
        draft={draft}
        session={props.session}
        paneFocused={props.paneFocused}
        compact={layout.compact}
        scopeKeys={scopes}
        toast={props.toast}
        keys={props.keys}
        autoFocus={() => props.paneFocused() && !creation.submitting()}
        openWorkspaceAttachment={openAttachment}
        runCommand={props.runCommand}
        creation={{
          submit: creation.submit,
          submitting: creation.submitting,
          commands: () => props.setup().commandDraft,
          controls: () => ({
            ...props.setup().agentControls,
            onDropdownClose: () => focusField?.(),
            disabled: creation.submitting(),
          }),
          focusInput: (focus) => {
            focusField = focus;
          },
        }}
      />
    </div>
  );
}
