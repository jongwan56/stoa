import { openPaneTarget } from "@stoa/agent-core/navigation";
import type { PaneModel } from "@stoa/agent-core/pane-model";
import {
  hideSubagentsFromTrack,
  providerSubagentKey,
  subagentDescriptors,
} from "@stoa/agent-core/subagents";
import { subagentsForParent } from "@stoa/agent-core/subagents/select";
import { hasFinished } from "@stoa/agent-core/subagents/track-presentation";
import { type Accessor, type Child, computed, untrack } from "@stoa/view";
import { BackgroundCommandsTrack } from "./background-commands";
import { SubagentsTrack } from "./subagents";
import { AgentTaskList } from "./task-list";
import { ComposerTrackBar } from "./track-bar";
import { WarningsTrack } from "./warnings";

/**
 * The Pane's context above the Composer, each list a pill of the track. Opening a subagent's
 * conversation goes through the navigation adapter, which places it as a Pane beside this one.
 */
export function AgentTracks(
  props: Accessor<{ model: PaneModel; serverId: string; agentId: string; composing: boolean }>,
): Child {
  const { model } = untrack(props);
  const parent = computed(() => {
    const { serverId, agentId } = props();
    return { serverId, parentAgentId: agentId };
  });
  const subagents = subagentsForParent(model, parent);
  const tasks = computed(() => {
    const list = model.conversation(props().agentId).tasks();
    return list?.length ? list : undefined;
  });
  const warnings = computed(() => model.agent(props().agentId)?.warnings);
  const backgroundTasks = computed(() => {
    const { agentId, composing } = props();
    const codex = model.agent(agentId)?.provider === "codex";
    if (!composing || !(codex || model.features()?.taskStop === true)) return;
    const { ready, state } = model.link();
    // Local agents and workflows have their own presentation.
    if (ready && state !== "recovering" && state !== "unavailable")
      return model
        .backgroundTasks()
        .filter((task) => task.kind !== "local_agent" && task.kind !== "local_workflow");
  });
  /** Stopping a task, where the Pane takes input and the agent stops tasks one by one. */
  const stopTask = computed(() => {
    const { agentId, composing } = props();
    const client = model.client();
    if (!composing || !client || model.features()?.taskStop !== true) return;
    return (id: string) => client.stopTask(agentId, id);
  });
  const archiveFinished = () =>
    untrack(() => {
      const { serverId, agentId } = props();
      const known = subagentDescriptors();
      const done = subagents().flatMap(({ id }) => {
        const child = known.get(providerSubagentKey(serverId, agentId, id));
        return child && hasFinished(child.status) ? [id] : [];
      });
      if (done.length) hideSubagentsFromTrack(serverId, agentId, done);
    });
  const content = computed(() => {
    const shown = {
      tasks: tasks(),
      subagents: subagents(),
      warnings: warnings(),
      commands: backgroundTasks() ?? [],
    };
    return shown.tasks?.length ||
      shown.subagents.length ||
      shown.warnings?.length ||
      shown.commands.length
      ? shown
      : null;
  });
  return (
    <ComposerTrackBar content={content}>
      {(shown) => [
        <AgentTaskList tasks={() => shown().tasks} />,
        <SubagentsTrack
          serverId={untrack(props).serverId}
          rows={() => shown().subagents}
          onOpenProviderSubagent={(parentAgentId, subagentId) =>
            openPaneTarget({
              serverId: untrack(props).serverId,
              target: { kind: "provider_subagent", parentAgentId, subagentId },
            })
          }
          onArchiveFinished={archiveFinished}
          onStop={stopTask}
        />,
        <BackgroundCommandsTrack tasks={() => shown().commands} onStop={stopTask} />,
        <WarningsTrack warnings={() => shown().warnings} />,
      ]}
    </ComposerTrackBar>
  );
}
