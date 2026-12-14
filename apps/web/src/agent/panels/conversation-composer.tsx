/**
 * What stands under the conversation: a draft's Composer, the running agent's Composer, the
 * archived agent's callout, or for a conversation shown without its Composer the callout back to
 * the agent that started it.
 */

import { archiveAgent } from "@stoa/agent-core/archive-agent";
import type { ContextAttachment } from "@stoa/agent-core/attachments/types";
import type { PaneDraft } from "@stoa/agent-core/composer-draft";
import { workspaceContextScope } from "@stoa/agent-core/context-attachments";
import { newDraftId } from "@stoa/agent-core/draft-key";
import { resolveDraftWorkingDirectory } from "@stoa/agent-core/draft-provider";
import { draftSetup } from "@stoa/agent-core/draft-setup";
import type { DraftPane } from "@stoa/agent-core/draft-transcript";
import { draftSetupOf, type LocalCommand } from "@stoa/agent-core/local-commands";
import { openPaneChanges } from "@stoa/agent-core/navigation";
import { agentFromReport } from "@stoa/agent-core/pane-snapshot";
import type { AgentReport } from "@stoa/agent-protocol/pane-wire";
import { type Accessor, type Child, computed, Show, untrack } from "@stoa/view";
import { text } from "@/i18n/text";
import { ArchivedAgentCallout } from "../callouts/archived-agent";
import { ParentAgentCallout } from "../callouts/parent-agent";
import { LiveComposer } from "../composer/composer";
import { DraftComposer } from "../composer/draft-composer";
import type { PaneComposer } from "../composer/editing-session";
import { paneScope } from "./pane-context";

interface LiveEditor {
  hostId: string;
  id: string;
  cwd: Accessor<string>;
  focused: Accessor<boolean>;
  editor: PaneComposer;
  savedInput: PaneDraft;
  clearNotice(): void;
  /** The Composer's height changed; the conversation keeps its end in view. */
  resized(): void;
  /** A prompt went out; the conversation goes to its end. */
  sent(): void;
}

export function ConversationComposer(
  props: LiveEditor & {
    draft: DraftPane | null;
    /** The conversation is shown without its Composer. */
    sheet: boolean;
    archived: Accessor<boolean>;
    archiving: Accessor<boolean>;
  },
): Child {
  const { draft, hostId, id } = props;
  if (draft) return <DraftEntry {...props} draft={draft} />;
  if (props.sheet) return <ConversationParent hostId={hostId} id={id} />;
  const mode = computed(() =>
    props.archived() ? "archived" : props.archiving() ? "archiving" : "live",
  );
  return () => {
    const current = mode();
    return untrack(() => {
      if (current === "archived")
        return <ArchivedAgentCallout model={paneScope().model} agentId={id} />;
      if (current === "archiving") return null;
      return <LivePromptEditor {...props} />;
    });
  };
}

function ConversationParent(props: { hostId: string; id: string }): Child {
  const { model } = paneScope();
  const parent = computed(() => model.agent(props.id)?.parentAgentId ?? null);
  return (
    <Show when={parent}>
      {(id: Accessor<string>) => () => {
        const parentAgentId = id();
        return untrack(() => (
          <ParentAgentCallout model={model} serverId={props.hostId} parentAgentId={parentAgentId} />
        ));
      }}
    </Show>
  );
}

/** A new agent's draft Composer, whose first send hands the Pane to the agent it creates. */
function DraftEntry(props: LiveEditor & { draft: DraftPane }): Child {
  const { hostId, draft, editor } = props;
  const pane = paneScope();
  const { model } = pane;
  const directory = resolveDraftWorkingDirectory({
    workspaceDirectory: pane.workspaceDirectory ?? null,
    initialSetup: draft.setup ?? null,
  });
  const setup = draftSetup({
    model,
    directory: () => directory ?? "",
    initialValues: draft.setup,
    initialProviderOptions: draft.setup?.providerOptions,
    active: pane.shown,
  });
  const created = (snapshot: AgentReport) => {
    model.putAgent(snapshot.id, (known) => ({
      ...agentFromReport(
        {
          ...snapshot,
          workspaceId: snapshot.workspaceId ?? known?.workspaceId ?? draft.workspaceId,
        },
        hostId,
      ),
      projectPlacement: known?.projectPlacement,
    }));
    pane.retargetCurrentTab({ kind: "agent", agentId: snapshot.id });
  };
  return (
    <DraftComposer
      model={model}
      serverId={hostId}
      workspaceId={draft.workspaceId}
      tabId={draft.tabId}
      draftId={draft.draftId}
      directory={() => directory}
      setup={setup}
      session={editor}
      paneFocused={props.focused}
      toast={pane.toast}
      keys={pane.keys}
      created={created}
    />
  );
}

function LivePromptEditor(props: LiveEditor): Child {
  const { hostId, id } = props;
  const pane = paneScope();
  const { model, workspaceId } = pane;

  const runCommand = async (command: LocalCommand) => {
    const snapshot = untrack(() => model.agent(id));
    if (!snapshot) throw new Error(text("common.errors.agentNotFound"));
    if (command.kind === "new-draft") {
      const setup = draftSetupOf(snapshot);
      pane.retargetCurrentTab({ kind: "draft", draftId: newDraftId(), setup });
    }
    await archiveAgent(model, { serverId: hostId, agentId: id });
  };
  const openWorkspaceAttachment = (attachment: ContextAttachment) => {
    if (attachment.kind === "review") openPaneChanges(hostId);
  };

  return (
    <LiveComposer
      model={model}
      serverId={hostId}
      agentId={id}
      workspaceId={workspaceId}
      cwd={props.cwd}
      draft={props.savedInput}
      session={props.editor}
      paneFocused={props.focused}
      scopeKey={computed(() =>
        workspaceContextScope({ serverId: hostId, cwd: props.cwd(), workspaceId }),
      )}
      toast={pane.toast}
      keys={pane.keys}
      runCommand={runCommand}
      openWorkspaceAttachment={openWorkspaceAttachment}
      attention={() => props.clearNotice()}
      resized={() => props.resized()}
      sending={() => props.sent()}
    />
  );
}
