import { text } from "@stoa/agent-core/i18n/text";
import type { TodoEntry } from "@stoa/agent-core/transcript";
import { type Accessor, type Child, computed, For, Show } from "@stoa/view";
import { TaskRow, taskState } from "./task-row";
import { ComposerTrackPill, ComposerTrackRow } from "./track-bar";

/**
 * The agent's task list as a pill counting the finished tasks ("2 of 5 tasks complete"), whose panel
 * lists every task as the conversation's task rows do. Nothing while there is no list.
 */
export function AgentTaskList(props: { tasks: Accessor<TodoEntry[] | undefined> }): Child {
  const tasks = computed(() => props.tasks() ?? []);
  const done = computed(() => tasks().filter((task) => taskState(task) === "done").length);
  const segments = computed(() => [
    {
      bucket: null,
      text: text("message.todo.tasksProgress", { completed: done(), total: tasks().length }),
    },
  ]);
  return (
    <Show when={() => tasks().length > 0}>
      <ComposerTrackPill
        testID="agent-task-list-header"
        segments={segments}
        panelTitle={text("message.todo.title")}
      >
        <For each={tasks} keyBy={(task, index) => task.id ?? `${index}:${task.text}`}>
          {(task) => (
            <ComposerTrackRow>
              <div class="min-w-0 flex-auto">{TaskRow(() => ({ task: task() }))}</div>
            </ComposerTrackRow>
          )}
        </For>
      </ComposerTrackPill>
    </Show>
  );
}
